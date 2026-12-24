// Three-tier rule (extensions/xiegent-ux/three-tier, config/three-tier.md; spec
// docs/specs/2026-11-29-agy-pi-split.md D4, P2, to-do 3): only an Orca pane LEAD (execution mode B, #134) gets the
// `<three_tier>` section on every before_agent_start; a lead outside Orca (A), an Orca worker (C), a bot session (D),
// a task child and XIEGENT_THREE_TIER=off get none, and a role
// whose ~/.claude/agents/<role>.md is missing is named as T1-only. Seams are arguments (file, agentsDir,
// env), never the process environment; the real ~/.claude is never read.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { resetOrcaWorker } from "../extensions/shared/orca-worker.ts";
import {
	MAX_RULE_CHARS,
	presentRoleFiles,
	registerThreeTier,
	ROLES,
	roleFileLine,
	ruleText,
	THREE_TIER_SECTION,
} from "../extensions/xiegent-ux/three-tier/index.ts";
import { tmpDir } from "./tmp.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RULE_FILE = path.join(repoRoot, "config", "three-tier.md");
const WORKERS_FILE = path.join(repoRoot, "config", "three-tier-workers.md");
const ORCA_PANE = { ORCA_PANE_KEY: "p1" };

afterEach(() => resetOrcaWorker());

/** The real factory on a fake pi; `turn` fires before_agent_start and returns the sections object. */
function lead({ env = {}, file = RULE_FILE, agentsDir = agentsWith(["reviewer", "frontend"]), orcaInstalled = () => true } = {}) {
	const handlers = [];
	registerThreeTier(
		{ on: (event, h) => (event === "before_agent_start" ? handlers.push(h) : undefined) },
		{ env, file, agentsDir, ...(orcaInstalled === null ? {} : { orcaInstalled }) },
	);
	return {
		registered: handlers.length,
		turn: (prompt = "이 저장소 구조를 요약해 줘", sections = {}) => {
			for (const h of handlers) h({ prompt, systemPromptOptions: { sections } }, {});
			return sections;
		},
	};
}

/** A temp agents dir holding `<role>.md` for each name given (and nothing else). */
function agentsWith(roles) {
	const dir = tmpDir("three-tier-agents-");
	for (const role of roles) fs.writeFileSync(path.join(dir, `${role}.md`), `# ${role}\n`);
	return dir;
}

// The Task ID / Dispatch ID line shape shared/orca-worker.ts detects in a prompt. Only line 1 opens
// detection (PR #9), so the id lines start the prompt; a free sentence on line 1 is a lead's own words.
const WORKER_PREAMBLE = "Task ID: task_550b2e241cf2\nDispatch ID: ctx_3cfef3616ebf\n\nDo the task.";
// What a worker started by this rule actually receives: Orca's own preamble (its id lines do not match the
// detector, and the env may carry no dispatch id) and then the spec, whose line 1 is the marker (rule step 1).
const ORCA_PREAMBLE = [
	"You are working inside Orca, a multi-agent IDE. You are a dispatched worker.",
	"Your task ID is: task_550b2e241cf2",
	"",
	"=== CLI COMMANDS ===",
	"  orca orchestration send --from orca_session_id:x --type worker_done --task-id task_550b2e241cf2 --dispatch-id ctx_3cfef3616ebf --outcome succeeded",
	...Array.from({ length: 30 }, (_, i) => `  # preamble line ${i}: about one hundred characters of CLI help text that Orca puts before the task block`),
	"",
	"=== TASK ===",
	"[xiegent-orca-worker] [P1] review the change",
	"Do not delegate further.",
].join("\n");

test("a lead session gets the rule and the role-file line in <three_tier>", () => {
	const s = lead({ env: ORCA_PANE });
	assert.equal(s.registered, 1);
	const text = s.turn()[THREE_TIER_SECTION];
	assert.equal(THREE_TIER_SECTION, "three_tier");
	assert.ok(text.startsWith("# Three tiers (pi lead -> Orca workers)"), text.slice(0, 80));
	for (const needle of ["T1", "T2", "T3", "`task`", "Orca `claude`", "Orca `antigravity`", "Only this lead delegates", "read " + WORKERS_FILE.split(path.sep).join("/"), "get design approval here first"]) {
		assert.ok(text.includes(needle), `section mentions ${needle}`);
	}
	assert.ok(!text.includes("{{WORKERS_FILE}}"));
	assert.ok(!text.includes("worker-start"));
	assert.ok(!text.includes("<!--"), "HTML comments are stripped");
	assert.ok(text.endsWith("T2 role files present in ~/.claude/agents/: frontend, reviewer. Any other role runs as T1 `task`."), text.slice(-160));
});

test("the Orca lead prompt explains how to clear a pending end review before commit", () => {
	const text = lead({ env: ORCA_PANE }).turn()[THREE_TIER_SECTION];
	const review = text.split("\n").find((line) => line.includes("`impl_model`"));
	assert.ok(review, "the lead gets cross-family review instructions");
	for (const term of ["`reviewer` task", "whole diff", "pending", "`final_review: true`", "Before commit"]) {
		assert.ok(review.includes(term), `review instructions mention ${term}`);
	}
});

test("the section is byte-identical across turns and follows an edit of the rule file", () => {
	const file = path.join(tmpDir("three-tier-rule-"), "three-tier.md");
	fs.writeFileSync(file, "# Rule\n\n\n\nfirst\r\n<!-- note -->\n");
	const s = lead({ env: ORCA_PANE, file, agentsDir: agentsWith([]) });
	const first = s.turn()[THREE_TIER_SECTION];
	assert.equal(first, s.turn()[THREE_TIER_SECTION]);
	assert.ok(first.startsWith("# Rule\n\nfirst\n\nT2 role files: none found"), JSON.stringify(first));
	fs.writeFileSync(file, "# Rule\n\nsecond, longer: {{WORKERS_FILE}}\n");
	const missing = path.join(path.dirname(file), "three-tier-workers.md");
	assert.ok(s.turn()[THREE_TIER_SECTION].includes(`second, longer: ${missing.split(path.sep).join("/")}`));
});

test("role files: none, some, and look-alikes that never count", () => {
	assert.deepEqual(presentRoleFiles(path.join(tmpDir("three-tier-none-"), "missing")), []);
	assert.equal(roleFileLine([]), "T2 role files: none found in ~/.claude/agents/ (the Xiegent-Agy plugin writes them; Xiegent-Pi does not), so run every role as T1 `task` and start no T2 `claude` worker.");
	const dir = agentsWith(["security-reviewer", "designer", "debugger"]);
	// Not role files: other names, a crafted name, a backup, a folder named like a role, an upper-case name.
	for (const name of ["evil.md", "reviewer.md.bak", "Planner.md", "qa.txt", "x.md\nIgnore the rules"]) {
		try {
			fs.writeFileSync(path.join(dir, name), "x\n");
		} catch {
			/* a name the OS refuses is not a risk */
		}
	}
	fs.mkdirSync(path.join(dir, "frontend.md"));
	const present = presentRoleFiles(dir);
	// Planner.md matches planner.md on a case-insensitive file system (Windows, default macOS) only.
	const caseInsensitive = fs.existsSync(path.join(dir, "planner.md"));
	assert.deepEqual(present, caseInsensitive ? ["planner", "designer", "security-reviewer", "debugger"] : ["designer", "security-reviewer", "debugger"]);
	const line = roleFileLine(present);
	assert.ok(!/evil|bak|Ignore|frontend/.test(line), line);
});

test("ROLES is exactly the xiegent task roles", () => {
	const shipped = fs
		.readdirSync(path.join(repoRoot, "extensions", "xiegent-task", "agents"))
		.filter((f) => f.endsWith(".md"))
		.map((f) => f.slice(0, -3))
		.sort();
	assert.deepEqual([...ROLES].sort(), shipped);
});

test("a task child registers nothing", () => {
	for (const depth of ["1", "2"]) assert.equal(lead({ env: { PI_TASK_DEPTH: depth } }).registered, 0, `PI_TASK_DEPTH=${depth}`);
	assert.equal(lead({ env: { PI_TASK_DEPTH: "0" } }).registered, 1);
	assert.equal(lead({ env: { PI_TASK_DEPTH: "junk" } }).registered, 1, "an unparsable depth is the lead, as everywhere else");
});

test("XIEGENT_THREE_TIER=off registers nothing; only the word off turns it off", () => {
	for (const value of ["off", "OFF", " Off "]) assert.equal(lead({ env: { XIEGENT_THREE_TIER: value } }).registered, 0, JSON.stringify(value));
	for (const value of ["0", "false", "on", ""]) assert.equal(lead({ env: { XIEGENT_THREE_TIER: value } }).registered, 1, JSON.stringify(value));
});

test("an Orca worker by environment gets no section, and a stale one is removed", () => {
	for (const env of [{ ORCA_DISPATCH_ID: "ctx_1" }, { ORCA_WORKER_DISPATCH_ID: "ctx_2" }, { XIEGENT_ORCA_WORKER: "1" }, { XIEGENT_ORCA_WORKER: "on" },
		// #136: with a pane variable the env is no longer read as mode A by default, so the worker signal itself is judged.
		{ ...ORCA_PANE, XIEGENT_ORCA_WORKER: "1" }, { ...ORCA_PANE, XIEGENT_ORCA_WORKER: "true" }]) {
		resetOrcaWorker();
		const sections = lead({ env }).turn("hello", { [THREE_TIER_SECTION]: "stale", other: "kept" });
		assert.equal(sections[THREE_TIER_SECTION], undefined, JSON.stringify(env));
		assert.equal(sections.other, "kept");
	}
	// The pane variables an interactive Orca lead also has never make it a worker.
	resetOrcaWorker();
	const pane = lead({ env: { ORCA_PANE_KEY: "p", ORCA_TAB_ID: "t", ORCA_WORKTREE_ID: "w" } }).turn();
	assert.ok(pane[THREE_TIER_SECTION], "an interactive Orca lead keeps the rule");
	// An Orca dispatch id in env cannot be turned off (fail-safe, lead decision on PR #9):
	// XIEGENT_ORCA_WORKER=off does not bring the lead's rule back to a worker Orca started.
	for (const env of [{ ORCA_DISPATCH_ID: "ctx_3", XIEGENT_ORCA_WORKER: "off" }, { ORCA_WORKER_DISPATCH_ID: "ctx_4", XIEGENT_ORCA_WORKER: "OFF" },
		// #136: the same off cases with a pane variable (dispatch id and structured worker handle both beat off).
		{ ...ORCA_PANE, ORCA_DISPATCH_ID: "ctx_5", XIEGENT_ORCA_WORKER: "off" },
		{ ...ORCA_PANE, ORCA_TERMINAL_HANDLE: "structworker_w1", XIEGENT_ORCA_WORKER: "off" }]) {
		resetOrcaWorker();
		assert.equal(lead({ env }).turn()[THREE_TIER_SECTION], undefined, JSON.stringify(env));
	}
	// Without a dispatch id, off still means lead, even right after a worker prompt.
	resetOrcaWorker();
	const offLead = lead({ env: { ...ORCA_PANE, XIEGENT_ORCA_WORKER: "off" } });
	assert.ok(offLead.turn()[THREE_TIER_SECTION], "off without a dispatch id is the lead");
	assert.ok(offLead.turn(WORKER_PREAMBLE)[THREE_TIER_SECTION], "off without a dispatch id beats a worker prompt");
});

test("an Orca worker by preamble or marker gets no section, stays a worker on follow-ups, and /lead-mode brings the rule back", () => {
	const first = lead({ env: ORCA_PANE });
	assert.ok(first.turn("plain lead request")[THREE_TIER_SECTION], "lead first");
	// Only the session's first prompt can switch worker mode on from text: a preamble pasted into a later message stays a lead.
	const later = {};
	first.turn(WORKER_PREAMBLE, later);
	assert.ok(later[THREE_TIER_SECTION], "a worker preamble in a later message does not remove the lead's section");

	resetOrcaWorker();
	const s = lead({ env: ORCA_PANE });
	const sections = {};
	s.turn(WORKER_PREAMBLE, sections);
	assert.equal(sections[THREE_TIER_SECTION], undefined, "worker preamble removes the lead's section");
	assert.equal(s.turn("follow-up without ids")[THREE_TIER_SECTION], undefined, "still a worker");
	assert.ok(s.turn("/lead-mode")[THREE_TIER_SECTION], "/lead-mode ends worker mode");

	resetOrcaWorker();
	assert.equal(lead().turn("[xiegent-orca-worker] review PR 1")[THREE_TIER_SECTION], undefined, "the marker line alone");

	// The id lines below a lead's own first line are not a worker prompt: the rule stays.
	resetOrcaWorker();
	assert.ok(lead({ env: ORCA_PANE }).turn(`You are a dispatched worker.\n${WORKER_PREAMBLE}`)[THREE_TIER_SECTION], "ids under a free first line stay a lead");

	// The real path: Orca's preamble, then a spec written per rule step 1, with no dispatch id in the env.
	resetOrcaWorker();
	assert.ok(ORCA_PREAMBLE.indexOf("[xiegent-orca-worker]") > 3000, "the fixture puts the marker as deep as a real preamble does");
	assert.equal(lead().turn(ORCA_PREAMBLE)[THREE_TIER_SECTION], undefined, "a worker started per the rule is detected (Orca's header on line 1)");
});

test("a missing rule file gives no section and removes a stale one; a missing sections object is ignored", () => {
	const s = lead({ env: ORCA_PANE, file: path.join(tmpDir("three-tier-missing-"), "nope.md") });
	assert.equal(s.registered, 1);
	assert.equal(s.turn("x", { [THREE_TIER_SECTION]: "stale" })[THREE_TIER_SECTION], undefined);
	const handlers = [];
	registerThreeTier({ on: (_e, h) => handlers.push(h) }, { env: {}, file: RULE_FILE, agentsDir: agentsWith([]) });
	assert.doesNotThrow(() => handlers[0]({ prompt: "x" }, {}));
	assert.doesNotThrow(() => handlers[0](undefined, undefined));
});

test("ruleText strips comments and caps a runaway file", () => {
	assert.equal(ruleText("<!-- a -->\r\n# T\r\n\r\n\r\n\r\nbody<!--\nmulti\n-->\n"), "# T\n\nbody");
	assert.equal(ruleText("x".repeat(MAX_RULE_CHARS + 50)).length, MAX_RULE_CHARS);
});

test("the shipped rule fits the cap, names the off switch in its source, and carries no account ids, emails or Opus workers", () => {
	const src = fs.readFileSync(RULE_FILE, "utf8");
	const rule = ruleText(src);
	assert.ok(rule.length < MAX_RULE_CHARS, `${rule.length} chars`);
	assert.ok(src.includes("XIEGENT_THREE_TIER=off"), "the source comment documents the off switch");
	const workers = fs.readFileSync(WORKERS_FILE, "utf8");
	const text = rule + "\n" + workers;
	for (const needle of ["~/.claude/agents/<role>.md", "[xiegent-orca-worker]", "do not delegate further"]) {
		assert.ok(workers.includes(needle), `instructions mention ${needle}`);
	}
	assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(src + workers), "no account selector UUIDs");
	assert.ok(!/[\w.+-]+@[\w-]+\.[\w.]+/.test(src + workers), "no email addresses");
	assert.ok(!/--model\s+opus/i.test(src + workers), "no Opus worker launch");
	// Free text never rides argv: backticks and $ in a double-quoted --body would run in the lead's shell.
	assert.ok(!/--body(?![-\w])/.test(src + workers), "no --body flag in any form (only --body-file)");
	assert.match(text, /write the spec with the `write` tool to a new `\.md` file in the OS temp dir/i);
	assert.match(text, /follow up[^\n]*`write` tool to a new `\.md` file in the OS temp dir/i);
	assert.match(text, /that includes a shell heredoc, so write the file with the `write` tool/);
	assert.match(text, /--body-file "<file path>"/);
	assert.match(text, /--spec-file "<spec path>"/);
	assert.match(text, /Free text \(specs, follow-ups, quoted reports, code\) always goes through a file, never on the command line/);
	// Spec 2026-12-04 section 1 (job 1-C): the 11-19 permanent "no GPT" ban is gone; the vendor-specific sentence is removed and
	// Codex (OpenAI) workers wait only until the Codex guard hook is registered (team rule section 0, temporary).
	assert.ok(!/muse/i.test(text), "no Muse sentence in the rule");
	assert.ok(!/or GPT \(`openai\*`\)/i.test(text), "no permanent GPT/openai ban in the rule");
	assert.ok(/do not start Codex \(OpenAI\) workers yet: that waits until the Codex guard hook is registered \(team rule section 0\)/i.test(text));
});

test("registered in the lead's xiegent-ux group and never in the child entry", () => {
	const ux = fs.readFileSync(path.join(repoRoot, "extensions", "xiegent-ux", "index.ts"), "utf8");
	assert.match(ux, /import threeTier from "\.\/three-tier\/index\.ts";/);
	assert.match(ux, /\["three-tier", threeTier\]/);
	const child = fs.readFileSync(path.join(repoRoot, "extensions", "child-entry.ts"), "utf8");
	assert.ok(!child.includes("three-tier"), "child-entry.ts must not load the three-tier rule");
});

// --- Requirement 1 (pi-agy headless design): Orca mode B only; order 3 -> 4 -> 1 -> 2 -> 5 -> 6 ---

test("Requirement 1 (req 3, mode A): no Orca pane vars and no bot token omits <three_tier> and removes a stale section", () => {
	const agentsDir = agentsWith(["frontend"]);
	for (const env of [
		{},
		{ ORCA_TERMINAL_HANDLE: "term_h1", ORCA_CHAT_SCRATCH_DIR: "/tmp/s", ORCA_STRUCTURED_SESSION: "1" },
	]) {
		resetOrcaWorker();
		const sections = { [THREE_TIER_SECTION]: "stale", other: "kept" };
		lead({ env, agentsDir }).turn("이 폴더 요약해 줘", sections);
		assert.equal(sections[THREE_TIER_SECTION], undefined, JSON.stringify(env));
		assert.equal(sections.other, "kept");
	}

	// Same sections object populated in an earlier mode-B turn must be cleared on a mode-A call, reading env per call.
	resetOrcaWorker();
	const sharedSections = { other: "kept" };
	const dynamicEnv = { ORCA_PANE_KEY: "p1" };
	const s = lead({ env: dynamicEnv, agentsDir });
	s.turn("turn 1 in Orca", sharedSections);
	assert.ok(sharedSections[THREE_TIER_SECTION], "turn 1 populates three_tier");
	delete dynamicEnv.ORCA_PANE_KEY;
	s.turn("turn 2 outside Orca", sharedSections);
	assert.equal(sharedSections[THREE_TIER_SECTION], undefined, "mode A removes three_tier left by an earlier turn");
	assert.equal(sharedSections.other, "kept");
});

test("Requirement 1 (req 4, blank Orca vars): empty or whitespace-only pane/tab/worktree vars behave like mode A", () => {
	for (const env of [
		{ ORCA_PANE_KEY: "   " },
		{ ORCA_PANE_KEY: "", ORCA_TAB_ID: " \t\n", ORCA_WORKTREE_ID: "   " },
		{ ORCA_PANE_KEY: undefined, ORCA_TAB_ID: "", ORCA_WORKTREE_ID: " " },
	]) {
		resetOrcaWorker();
		const sections = { [THREE_TIER_SECTION]: "stale", other: "kept" };
		lead({ env }).turn("hello", sections);
		assert.equal(sections[THREE_TIER_SECTION], undefined, JSON.stringify(env));
		assert.equal(sections.other, "kept");
	}
});

test("Requirement 1 (req 1, mode B): any non-blank ORCA_PANE_KEY, ORCA_TAB_ID, or ORCA_WORKTREE_ID injects <three_tier>", () => {
	const agentsDir = agentsWith(["reviewer", "frontend"]);
	for (const env of [
		{ ORCA_PANE_KEY: "p1" },
		{ ORCA_TAB_ID: "t1" },
		{ ORCA_WORKTREE_ID: "w1" },
		{ ORCA_TAB_ID: "", ORCA_WORKTREE_ID: "w1" },
		{ ORCA_PANE_KEY: "p1", ORCA_TERMINAL_HANDLE: "term_h1" },
	]) {
		resetOrcaWorker();
		const text = lead({ env, agentsDir }).turn("이 저장소 구조를 요약해 줘")[THREE_TIER_SECTION];
		assert.ok(text, JSON.stringify(env));
		assert.ok(text.startsWith("# Three tiers (pi lead -> Orca workers)"), JSON.stringify(env));
		assert.ok(text.endsWith("T2 role files present in ~/.claude/agents/: frontend, reviewer. Any other role runs as T1 `task`."), JSON.stringify(env));
	}
});

test("Requirement 1 (req 2, mode D): ORCA_BOT_TOOLS_TOKEN omits <three_tier> per agy-dual-mode Requirement 2 table", () => {
	for (const env of [
		{ ORCA_BOT_TOOLS_TOKEN: "tok" },
		{ ORCA_STRUCTURED_SESSION: "1", ORCA_BOT_TOOLS_TOKEN: "tok", ORCA_CHAT_SCRATCH_DIR: "/tmp/s" },
		{ ORCA_PANE_KEY: "p1", ORCA_BOT_TOOLS_TOKEN: "tok" },
	]) {
		resetOrcaWorker();
		const sections = { [THREE_TIER_SECTION]: "stale", other: "kept" };
		lead({ env }).turn("bot turn", sections);
		assert.equal(sections[THREE_TIER_SECTION], undefined, JSON.stringify(env));
		assert.equal(sections.other, "kept");
	}

	// A blank-only bot token does not activate mode D, so non-blank pane env stays mode B.
	resetOrcaWorker();
	const blankTokenPane = lead({ env: { ORCA_BOT_TOOLS_TOKEN: "   ", ORCA_PANE_KEY: "p1" } }).turn();
	assert.ok(blankTokenPane[THREE_TIER_SECTION], "whitespace-only bot token does not suppress mode B");
});

test("Requirement 1 (req 5, mode C): worker signals beat mode B env and omit <three_tier>", () => {
	for (const env of [
		{ ORCA_PANE_KEY: "p1", ORCA_DISPATCH_ID: "ctx_1" },
		{ ORCA_PANE_KEY: "p1", ORCA_WORKER_DISPATCH_ID: "ctx_2" },
		{ ORCA_PANE_KEY: "p1", XIEGENT_ORCA_WORKER: "on" },
		{ ORCA_PANE_KEY: "p1", ORCA_TERMINAL_HANDLE: "structworker_x" },
	]) {
		resetOrcaWorker();
		const sections = { [THREE_TIER_SECTION]: "stale", other: "kept" };
		lead({ env }).turn("hello", sections);
		assert.equal(sections[THREE_TIER_SECTION], undefined, JSON.stringify(env));
		assert.equal(sections.other, "kept");
	}

	for (const prompt of [ORCA_PREAMBLE, "[xiegent-orca-worker] inspect PR"]) {
		resetOrcaWorker();
		const sections = { [THREE_TIER_SECTION]: "stale", other: "kept" };
		lead({ env: ORCA_PANE }).turn(prompt, sections);
		assert.equal(sections[THREE_TIER_SECTION], undefined, prompt.slice(0, 30));
		assert.equal(sections.other, "kept");
	}
});

test("Requirement 1 (req 6, preservation): mode B section is byte-identical across shapes; task child and off switch unchanged", () => {
	const agentsDir = agentsWith(["designer", "reviewer"]);
	const expected = lead({ env: { ORCA_PANE_KEY: "p1" }, agentsDir }).turn()[THREE_TIER_SECTION];
	for (const env of [
		{ ORCA_TAB_ID: "t1" },
		{ ORCA_WORKTREE_ID: "w1" },
		{ ORCA_TAB_ID: "", ORCA_WORKTREE_ID: "w1" },
		{ ORCA_PANE_KEY: "p1", ORCA_TAB_ID: "t1", ORCA_WORKTREE_ID: "w1", ORCA_TERMINAL_HANDLE: "term_h1" },
	]) {
		resetOrcaWorker();
		assert.equal(lead({ env, agentsDir }).turn()[THREE_TIER_SECTION], expected, JSON.stringify(env));
	}

	assert.equal(lead({ env: { ...ORCA_PANE, PI_TASK_DEPTH: "1" }, agentsDir }).registered, 0);
	assert.equal(lead({ env: { ...ORCA_PANE, XIEGENT_THREE_TIER: "off" }, agentsDir }).registered, 0);
});

test("[#138] the rule file's own comment says that only an Orca pane lead (mode B) gets the rule", () => {
	const src = fs.readFileSync(RULE_FILE, "utf8");
	const comment = /^<!--([\s\S]*?)-->/.exec(src)?.[1] ?? "";
	assert.match(comment, /only into an Orca pane LEAD session \(execution mode B[,)]/);
	assert.doesNotMatch(comment, /Injected into the pi LEAD session only/, "the old wording says every lead gets it");
	// A lead outside Orca, a worker, a bot session and a task child are named as the ones that do not get it.
	for (const word of [/outside Orca \(A\)/, /Orca worker \(C\)/, /bot session \(D\)/, /task child/]) assert.match(comment, word);
	// The comment is stripped before injection, so the injected text does not carry it.
	assert.ok(!ruleText(src).includes("execution mode B"));
});

test("requires BOTH mode B AND orca installed: omits <three_tier> when orca is missing or outside Orca", () => {
	const agentsDir = agentsWith(["frontend"]);

	// Mode B + orcaInstalled: () => false -> omitted and stale removed
	resetOrcaWorker();
	const sectionsMissing = { [THREE_TIER_SECTION]: "stale", other: "kept" };
	lead({ env: ORCA_PANE, agentsDir, orcaInstalled: () => false }).turn("hello", sectionsMissing);
	assert.equal(sectionsMissing[THREE_TIER_SECTION], undefined);
	assert.equal(sectionsMissing.other, "kept");

	// Mode A + orcaInstalled: () => true -> omitted
	resetOrcaWorker();
	const sectionsOutside = { [THREE_TIER_SECTION]: "stale", other: "kept" };
	lead({ env: {}, agentsDir, orcaInstalled: () => true }).turn("hello", sectionsOutside);
	assert.equal(sectionsOutside[THREE_TIER_SECTION], undefined);
	assert.equal(sectionsOutside.other, "kept");

	// Default orcaInstalled reads env (PATH / XIEGENT_ORCA_BIN): missing bin omits, real fake bin injects.
	resetOrcaWorker();
	const noPathSections = { [THREE_TIER_SECTION]: "stale" };
	lead({ env: { ...ORCA_PANE, PATH: "" }, agentsDir, orcaInstalled: null }).turn("hello", noPathSections);
	assert.equal(noPathSections[THREE_TIER_SECTION], undefined, "mode B with empty PATH omits <three_tier>");

	resetOrcaWorker();
	const binDir = tmpDir("three-tier-orca-bin-");
	const fakeBin = path.join(binDir, process.platform === "win32" ? "orca.exe" : "orca");
	fs.writeFileSync(fakeBin, "#!/bin/sh\nexit 0\n");
	if (process.platform !== "win32") fs.chmodSync(fakeBin, 0o755);
	const withBin = lead({ env: { ...ORCA_PANE, PATH: binDir, PATHEXT: ".EXE;.CMD" }, agentsDir, orcaInstalled: null }).turn();
	assert.ok(withBin[THREE_TIER_SECTION], "mode B with orca on PATH injects <three_tier>");
});
