// Tests for the longcall gate (extensions/xiegent-guard/longcall/gate.ts):
// a bash call that can exceed 30s (timeout > 30, a `timeout N` wrapper over 30,
// a gh command with watch in its argv (parser: only command words trigger;
// quoted or argument-only gh/watch data does not), --watch anywhere in the
// raw text, per-sleep durations in the same segment summing over 30s, or sleep
// infinity/inf) is blocked unless the same assistant response carries a
// non-blank explanation (10+ non-space chars) before that tool call.
// Foreground waits are ALWAYS blocked, explanation or not: gh run watch,
// gh --watch flags, the `watch` command, sleep totals over 120s (polling
// loops), and tool timeout or `timeout N` wrapper values over 300s. Those pass
// only backgrounded (a command ending in `&`, or starting with `setsid`); the
// block reason recommends the background tool
// `bg_run({command: <cmd>, label: <name>})` and says not to sleep or tail-poll.
// 30-300s keeps the
// explain-first rule. Raw-text matching is conservative on purpose for sleeps
// and --watch: quoted sleep durations (sleep "31") and --watch anywhere
// (even a comment) still count, and sleep $N is allowed because an unparsable
// duration is ignorance, not evidence. Only gh/watch word detection is
// parser-based: quoted or argument-only gh/watch data
// (git log --grep="gh run watch") is not a command and stays allowed, while
// an argument whose dequoted value is watch still counts (`gh run "watch" 1`).
// Loop sleeps repeat: for-in list items, brace ranges, literal `seq N` and a
// literal C-style bound multiply the body's sleep; while/until and unknown
// counts are unbounded, so either marks the foreground call. Pure logic comes from gate.ts (no pi imports); wiring comes from
// the default export of index.ts. Modules are loaded with dynamic import:
// a failing import must fail the test.
//
// The wiring never blocks: a gate decision becomes ONE ui.notify warning per
// agent run (reset on before_agent_start), and that call's tool_result gets the
// reason appended as a trailing `[longcall] ` text line. A second long call in
// the same run warns nothing more; the next run warns again.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GATE_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "longcall", "gate.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-guard", "longcall", "index.ts");

const gate = await import(pathToFileURL(GATE_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const {
	LONGCALL_TAG,
	TIMEOUT_LIMIT,
	FOREGROUND_TIMEOUT_LIMIT,
	SLEEP_ALWAYS_TOTAL,
	EXPLAIN_MIN,
	buildReason,
	buildBackgroundReason,
	isBackgrounded,
	timeoutWrapperSeconds,
	hasWatchCommand,
	totalSleepSeconds,
	findAlwaysBlockCause,
	parseDuration,
	commandCauses,
	findLongcallCause,
	contentBlocks,
	parentCallIds,
	textBeforeCall,
	textBeforeCallFromBranch,
	lastAssistantBlocks,
	noteAssistantMessage,
	noteAssistantDelta,
	beginMessage,
	emptyGateState,
	gateToolCall,
} = gate;

const asst = (content) => ({ role: "assistant", content });
const t = (text) => ({ type: "text", text });
const call = (id, name = "bash") => ({ type: "toolCall", id, name, arguments: {} });
const fresh = () => emptyGateState();
const LONG = "CI가 끝날 때까지 기다린다, 최대 10분 정도";

test("constants: tag, timeout limits, explanation minimum", () => {
	assert.equal(LONGCALL_TAG, "[longcall-gate]");
	assert.equal(TIMEOUT_LIMIT, 30);
	assert.equal(FOREGROUND_TIMEOUT_LIMIT, 300);
	assert.equal(SLEEP_ALWAYS_TOTAL, 120);
	assert.equal(EXPLAIN_MIN, 10);
	assert.ok(buildReason("x").startsWith("[longcall-gate] This call may exceed 30s (x)."));
	assert.ok(buildReason("x").includes("timeout 30s or less"));
	assert.ok(buildBackgroundReason("x", "gh run watch 1").startsWith("[longcall-gate] Foreground wait call (x)."));
	assert.ok(buildBackgroundReason("x", "gh run watch 1").includes("bg_run({command:"));
	assert.ok(buildBackgroundReason("x", "gh run watch 1").includes('"gh run watch 1"'));
	assert.ok(buildBackgroundReason("x", "gh run watch 1").includes("Do not poll with sleep or tail"));
	assert.ok(!buildBackgroundReason("x", "gh run watch 1").includes("tail -n"));
});

test("findLongcallCause: timeout over 30 is a long call", () => {
	assert.match(findLongcallCause("ls -la", 31), /timeout 31/);
	assert.match(findLongcallCause("ls -la", 2400), /timeout 2400/);
	assert.equal(findLongcallCause("ls -la", 30), undefined);
	assert.equal(findLongcallCause("ls -la", undefined), undefined);
	assert.equal(findLongcallCause("ls -la", "2400"), undefined, "a string timeout is not a number");
	assert.equal(findLongcallCause("ls -la", Number.NaN), undefined);
});

test("findLongcallCause: gh command + watch words (parser: command words only)", () => {
	assert.deepEqual(commandCauses("gh run watch 1"), ["gh run watch"]);
	assert.deepEqual(commandCauses("cd x && gh run watch 1"), ["gh run watch"]);
	assert.deepEqual(commandCauses("gh run watch --exit-status 5"), ["gh run watch"]);
	assert.deepEqual(commandCauses("gh -R o/r run watch 1"), ["gh run watch"]);
	assert.deepEqual(commandCauses('nice "-n" 5 gh run watch 1'), ["gh run watch"]);
	assert.deepEqual(commandCauses('bash -c "gh run watch 1"'), ["gh run watch"]);
	assert.deepEqual(commandCauses('env "-S gh run watch 1"'), ["gh run watch"]);
	assert.deepEqual(commandCauses('nice "-n" 5 env -S "gh run watch 1"'), ["gh run watch"]);
	assert.deepEqual(commandCauses('git log --grep="gh run watch"'), [], "a quoted argument is data, not a command: allow");
	assert.deepEqual(commandCauses("git status"), []);
	assert.deepEqual(commandCauses("gh run view 1"), [], "view is not watch");
	assert.deepEqual(commandCauses("gh run list"), []);
	assert.deepEqual(commandCauses("gh pr checks 57"), [], "checks without watch is fast");
	assert.deepEqual(commandCauses("gh pr checks 57 -w"), [], "-w is --web, not watch");
});

test("findLongcallCause: quoted subcommands count by dequoted value", () => {
	for (const command of ['gh run "watch" 1', "gh run 'watch' 1", "gh run w\\atch 1", 'gh "run" "watch" 1']) {
		assert.deepEqual(commandCauses(command), ["gh run watch"], `shell removes the quotes: ${command}`);
		assert.ok(gateToolCall("bash", { command }, emptyGateState(), {}), `must block: ${command}`);
	}
	for (const command of ['git log --grep="gh run watch"', 'git log --grep="watch"', 'echo "gh run watch"']) {
		assert.deepEqual(commandCauses(command), [], `one argument word, not command words: ${command}`);
		assert.equal(gateToolCall("bash", { command }, emptyGateState(), {}), undefined, `must allow: ${command}`);
	}
});

test("findLongcallCause: --watch anywhere (raw match)", () => {
	// Only a `--watch` flag: the cause says so instead of the wrong `gh run watch`.
	assert.deepEqual(commandCauses("gh pr checks 57 --watch"), ["gh pr checks --watch"]);
	assert.deepEqual(commandCauses("gh pr checks --watch --interval 10"), ["gh pr checks --watch"]);
	assert.deepEqual(commandCauses("gh --repo owner/repo pr checks 57 --watch"), ["gh pr checks --watch"]);
	assert.deepEqual(commandCauses("gh pr view 57 --watch"), ["gh pr checks --watch"], "conservative: any --watch counts");
	assert.deepEqual(commandCauses("gh run watch 1"), ["gh run watch"], "a real watch argument keeps its own cause");
});

test("findLongcallCause: sleep over 30 (raw match)", () => {
	assert.deepEqual(commandCauses("sleep 31"), ["sleep 31s"]);
	assert.deepEqual(commandCauses("sleep 60"), ["sleep 60s"]);
	assert.deepEqual(commandCauses("sleep 45s"), ["sleep 45s"]);
	assert.deepEqual(commandCauses("sleep 2m"), ["sleep 120s"]);
	assert.deepEqual(commandCauses('sleep "31"'), ["sleep 31s"], "quotes are stripped, not parsed");
	assert.deepEqual(commandCauses("sleep 0.6m"), ["sleep 36s"]);
	assert.deepEqual(commandCauses("sleep 1e2"), ["sleep 100s"]);
	assert.deepEqual(commandCauses("sleep infinity"), ["sleep infinity"]);
	assert.deepEqual(commandCauses("sleep inf"), ["sleep infinity"]);
	assert.deepEqual(commandCauses('echo "$(echo "a # b")"; sleep 60'), ["sleep 60s"]);
	assert.deepEqual(commandCauses("nice \"-n\" 5 bash <<EOF\nsleep 60\nEOF"), ["sleep 60s"]);
	assert.deepEqual(commandCauses("sleep 1 # <<EOF\nsleep 1 # 60\nEOF"), [], "'# ' ends the segment at 1s: allow");
	assert.deepEqual(commandCauses("sleep 30"), []);
	assert.deepEqual(commandCauses("sleep 5"), []);
	assert.deepEqual(commandCauses("sleep $N"), [], "$N is not a number: ignorance over false confidence");
	assert.deepEqual(commandCauses("echo hello"), []);
	assert.deepEqual(commandCauses("git status"), []);
});

test("findLongcallCause: a sleep segment ends at shell operators", () => {
	// 차단: 어느 출현이든 같은 구간 합계가 30을 넘는다.
	assert.deepEqual(commandCauses("sleep 60; echo done"), ["sleep 60s"]);
	assert.deepEqual(commandCauses("sleep 31;"), ["sleep 31s"]);
	assert.deepEqual(commandCauses("(sleep 45)"), ["sleep 45s"]);
	assert.deepEqual(commandCauses("echo a; sleep 40"), ["sleep 40s"]);
	assert.deepEqual(commandCauses("sleep 20 11"), ["sleep 31s"], "GNU처럼 인자를 합산한다");
	assert.deepEqual(commandCauses("sleep 1; sleep 60"), ["sleep 60s"], "두 번째 출현만 길어도 차단");
	// 허용: 연산자·줄바꿈·기간 아님 뒤 숫자는 합산하지 않는다.
	assert.deepEqual(commandCauses("sleep 2; git log -n 50"), []);
	assert.deepEqual(commandCauses("sleep 1 && head -n 100 x"), []);
	assert.deepEqual(commandCauses("sleep 5; echo 2024"), []);
	assert.deepEqual(commandCauses("sleep 20 10"), [], "합계 30은 상한 이하라 허용");
	assert.deepEqual(commandCauses("sleep 1m30s"), [], "parseDuration이 모르는 표기는 모름으로 둔다");
	assert.deepEqual(commandCauses("sleep 1 # retry budget 60"), [], "'#'에서 구간이 끝나 1초라 허용");
});

test("findLongcallCause: sleep durations sum per segment; operators and newlines end it", () => {
	// 차단: 같은 구간 안 기간 합계가 30을 넘는다.
	assert.deepEqual(commandCauses("sleep 20 15"), ["sleep 35s"], "같은 구간 합계 35초라 차단");
	assert.deepEqual(commandCauses("sleep 1\nsleep 40"), ["sleep 40s"], "두 번째 줄 출현만 길어도 차단");
	assert.deepEqual(commandCauses("(sleep 40)"), ["sleep 40s"]);
	assert.equal(findLongcallCause("sleep 20 15", undefined), "sleep 35s");
	// 허용: `;` `&` `|` `)` 줄바꿈 뒤 숫자는 합산하지 않는다.
	assert.deepEqual(commandCauses("sleep 10 &&sleep 25"), [], "&& 뒤 숫자는 새 구간이라 허용");
	assert.deepEqual(commandCauses("sleep 20\n15"), [], "줄바꿈 뒤 숫자는 합산하지 않아 허용");
	assert.deepEqual(commandCauses("sleep\n40"), [], "sleep 바로 뒤 줄바꿈이면 기간 없음이라 허용");
	assert.deepEqual(commandCauses("sleep 5; echo 60"), []);
	assert.deepEqual(commandCauses("sleep $N"), [], "$N은 숫자가 아니라 허용");
	assert.equal(findLongcallCause("sleep 10 &&sleep 25", undefined), undefined);
	assert.equal(findLongcallCause("sleep 1\nsleep 40", undefined), "sleep 40s");
});

test("parseDuration: units", () => {
	assert.equal(parseDuration("31"), 31);
	assert.equal(parseDuration("45s"), 45);
	assert.equal(parseDuration("2m"), 120);
	assert.equal(parseDuration("1h"), 3600);
	assert.equal(parseDuration(".6m"), 36, "GNU leading-dot float with a unit");
	assert.equal(parseDuration("1e2"), 100, "GNU exponent notation");
	assert.equal(parseDuration("abc"), undefined);
	assert.equal(parseDuration("--watch"), undefined);
});

test("BLOCK: timeout 31 with no text", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command: "ls -la", timeout: 31 }, s, { toolCallId: "c1" });
	assert.ok(v, "must be blocked");
	assert.ok(v.reason.includes("[longcall-gate]"));
	assert.ok(v.reason.includes("timeout 31s"));
	assert.ok(v.cause.includes("timeout 31s"));
});

test("BLOCK: gh run watch with no text", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command: "gh run watch 1" }, s, { toolCallId: "c1" });
	assert.ok(v, "must be blocked");
	assert.ok(v.reason.includes("[longcall-gate]"));
	assert.ok(v.cause.includes("gh run watch"));
});

test("BLOCK: gh pr checks --watch with no text", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command: "gh pr checks 57 --watch" }, s, { toolCallId: "c1" });
	assert.ok(v, "must be blocked");
	assert.ok(v.cause.includes("gh pr checks --watch"));
});

test("BLOCK: sleep 31 with no text", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command: "sleep 31" }, s, { toolCallId: "c1" });
	assert.ok(v, "must be blocked");
	assert.ok(v.cause.includes("sleep"));
});

test("BLOCK: text only after the call does not count", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1"), t(LONG)]));
	const v = gateToolCall("bash", { command: "gh run watch 1" }, s, { toolCallId: "c1" });
	assert.ok(v, "trailing text must not count");
});

test("BLOCK: blank or very short text only", () => {
	for (const text of ["   \n  ", "짧다", "abc", "12345"]) {
		const s = fresh();
		noteAssistantMessage(s, asst([t(text), call("c1")]));
		const v = gateToolCall("bash", { command: "sleep 31" }, s, { toolCallId: "c1" });
		assert.ok(v, `must be blocked: ${JSON.stringify(text)}`);
	}
});

test("BLOCK: text in a previous message only", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG)]));
	noteAssistantMessage(s, asst([call("c1")]));
	assert.equal(s.blocks.length, 1, "the new message must replace the old one");
	const v = gateToolCall("bash", { command: "gh run watch 1" }, s, { toolCallId: "c1" });
	assert.ok(v, "a previous message must not count");
});

test("BLOCK: thinking blocks only are not an explanation", () => {
	const s = fresh();
	noteAssistantMessage(
		s,
		asst([{ type: "thinking", thinking: `${LONG} ${LONG} 충분히 긴 생각 블록이다` }, call("c1")]),
	);
	const v = gateToolCall("bash", { command: "gh run watch 1" }, s, { toolCallId: "c1" });
	assert.ok(v, "thinking must not count as an explanation");
});

test("ALLOW: text before an earlier tool call covers the second call too", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG), call("c1"), call("c2")]));
	assert.equal(gateToolCall("bash", { command: "sleep 31" }, s, { toolCallId: "c1" }), undefined);
	assert.equal(
		gateToolCall("bash", { command: "sleep 40" }, s, { toolCallId: "c2" }),
		undefined,
		"text anywhere earlier in the same response counts",
	);
});

test("ALLOW: text before the second tool call covers it", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG), call("c1"), t("두 번째도 같은 CI를 또 기다린다"), call("c2")]));
	assert.equal(gateToolCall("bash", { command: "sleep 40" }, s, { toolCallId: "c2" }), undefined);
});

test("ALLOW: timeout 30, no timeout, ordinary short commands", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	for (const input of [
		{ command: "ls -la", timeout: 30 },
		{ command: "ls -la" },
		{ command: "git status" },
		{ command: "gh pr checks 57" },
		{ command: "sleep 5" },
	]) {
		assert.equal(gateToolCall("bash", input, s, { toolCallId: "c1" }), undefined, JSON.stringify(input));
	}
});

test("ALLOW: explained timeout 240 (30-300 keeps the explain-first rule)", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG), call("c1")]));
	assert.equal(gateToolCall("bash", { command: "ls -la", timeout: 240 }, s, { toolCallId: "c1" }), undefined);
});

test("BLOCK: explained gh run watch stays blocked (rule 1: explanation never unblocks a foreground wait)", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG), call("c1")]));
	const v = gateToolCall("bash", { command: "gh run watch 1", timeout: 2400 }, s, { toolCallId: "c1" });
	assert.ok(v, "an explained foreground wait must still be blocked");
	assert.ok(v.reason.includes("[longcall-gate]"));
	assert.ok(v.reason.includes("bg_run"), "the reason must recommend the background tool");
	assert.ok(v.reason.includes("Do not poll with sleep or tail"));
});

test("ALLOW: non-bash tools are never gated", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	assert.equal(gateToolCall("read", { path: "a.ts" }, s, { toolCallId: "c1" }), undefined);
	assert.equal(gateToolCall("edit", { path: "a.ts" }, s, { toolCallId: "c1" }), undefined);
	assert.equal(gateToolCall("task", { subagent_type: "backend" }, s, { toolCallId: "c1" }), undefined);
});

test("BOUNDARY: markdown text and code fences count as an explanation", () => {
	for (const text of [
		`**${LONG}** 기다린다`,
		`> ${LONG} 기다린다`,
		`\`\`\`bash\nsleep 31\n\`\`\`\n${LONG} 기다린다`,
		`# ${LONG} 기다린다`,
	]) {
		const s = fresh();
		noteAssistantMessage(s, asst([t(text), call("c1")]));
		assert.equal(
			gateToolCall("bash", { command: "sleep 31" }, s, { toolCallId: "c1" }),
			undefined,
			`must allow: ${JSON.stringify(text).slice(0, 40)}`,
		);
	}
});

test("BOUNDARY: a chained foreground wait stays blocked even when explained", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command: "cd x && gh run watch 1" }, s, { toolCallId: "c1" });
	assert.ok(v, "the chained watch must be blocked");
	const explained = fresh();
	noteAssistantMessage(explained, asst([t(LONG), call("c1")]));
	const v2 = gateToolCall("bash", { command: "cd x && gh run watch 1" }, explained, { toolCallId: "c1" });
	assert.ok(v2, "an explained chained foreground wait must still be blocked");
	assert.ok(String(v2.reason).includes("bg_run"));
});

test("ALLOW: quoted/non-command gh-watch strings are data, not commands", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	for (const command of ['echo "gh run watch"', "echo gh run watch", 'git log --grep="gh run watch"']) {
		assert.equal(
			gateToolCall("bash", { command }, s, { toolCallId: "c1" }),
			undefined,
			`must allow (data, not a command): ${command}`,
		);
	}
	const v = gateToolCall("bash", { command: 'echo "gh run watch"', timeout: 2400 }, s, {
		toolCallId: "c1",
	});
	assert.ok(v, "the timeout still makes it a long call");
	assert.ok(v.cause.includes("timeout 2400s"));
});

test("BOUNDARY: substitutions are scanned", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command: "echo $(gh run watch 1)" }, s, { toolCallId: "c1" });
	assert.ok(v, "a watch inside $(...) still runs long");
});

test("commandCauses: quotes, wrappers, and shells are NOT skipped (raw match)", () => {
	for (const command of [
		'gh "run" watch 1',
		'env "-u" FOO gh run watch 1',
		"env gh run watch 1",
		"timeout 600 gh run watch 1",
		"env FOO=1 sleep 31",
		"timeout 600 sleep 31",
		'bash -c "gh run watch 1"',
		"sh -c 'sleep 31'",
	]) {
		assert.ok(commandCauses(command).length > 0, command);
	}
});

test("commandCauses: leading wrappers do not hide a long call", () => {
	for (const command of [
		"env gh run watch 1",
		"env FOO=1 BAR=2 gh run watch 1",
		"time gh run watch 1",
		"nohup gh run watch 1",
		"nice gh run watch 1",
		"timeout 600 gh run watch 1",
	]) {
		assert.deepEqual(commandCauses(command), ["gh run watch"], command);
	}
	assert.deepEqual(commandCauses("env FOO=1 sleep 31"), ["sleep 31s"]);
	assert.deepEqual(commandCauses("timeout 600 sleep 31"), ["sleep 31s"]);
});

test("commandCauses: repo options and quoted wrapper options do not hide a long call", () => {
	assert.deepEqual(commandCauses("gh -R owner/repo run watch 1"), ["gh run watch"]);
	assert.deepEqual(commandCauses("gh --repo owner/repo pr checks 57 --watch"), ["gh pr checks --watch"]);
	assert.deepEqual(commandCauses("gh --repo=o/r run watch 1"), ["gh run watch"]);
	assert.deepEqual(commandCauses("gh -R o/r run list"), [], "list is not watch");
	assert.deepEqual(commandCauses("gh pr checks 57 -w"), [], "-w is --web, not watch");
	assert.deepEqual(commandCauses('nice "-n" 5 gh run watch 1'), ["gh run watch"]);
	assert.deepEqual(commandCauses('env "-u" FOO gh run watch 1'), ["gh run watch"]);
});

test("commandCauses: case-sensitive, whole words only", () => {
	assert.deepEqual(commandCauses("GH RUN WATCH 1"), [], "uppercase is not matched");
	assert.deepEqual(commandCauses("Sleep 60"), [], "uppercase sleep is not matched");
	assert.deepEqual(commandCauses("sleeper 60"), [], "sleep must be a whole word");
	assert.deepEqual(commandCauses("xgh watch 1"), [], "gh must be a whole word");
	assert.deepEqual(commandCauses("gh run list"), []);
});

test("commandCauses: comments do not hide a long call (raw match)", () => {
	assert.deepEqual(commandCauses("sleep 1 # retry budget 60 seconds"), [], "'#'에서 구간이 끝나 1초라 허용");
	assert.deepEqual(commandCauses("gh pr checks 57 # --watch is not needed"), ["gh pr checks --watch"], "conservative: --watch in a comment counts");
	assert.deepEqual(commandCauses('echo "a # b"; sleep 60'), ["sleep 60s"]);
	assert.deepEqual(commandCauses("echo a#b; sleep 60"), ["sleep 60s"]);
});

test("commandCauses: shell code strings are raw text too", () => {
	for (const command of [
		'bash -c "gh run watch 1"',
		"sh -c 'gh run watch 1'",
		'zsh -c "gh run watch 1"',
		'pwsh -Command "gh run watch 1"',
		'env bash -c "gh run watch 1"',
	]) {
		assert.deepEqual(commandCauses(command), ["gh run watch"], command);
	}
	assert.deepEqual(commandCauses('bash -c "sleep 31"'), ["sleep 31s"]);
});

test("commandCauses: data-only strings do not count; real code layers do", () => {
	for (const command of [
		'echo "gh run watch"',
		'git commit -m "gh run watch"',
		'git log --grep="gh run watch"',
		"echo gh run watch",
		'bash -c "echo gh run watch"',
	]) {
		assert.deepEqual(commandCauses(command), [], `data, not a gh command: ${command}`);
	}
	assert.deepEqual(commandCauses("printf 'sleep 60'"), ["sleep 60s"], "sleep stays raw-text");
	assert.deepEqual(
		commandCauses('bash -c "gh run watch 1"'),
		["gh run watch"],
		"a gh command inside -c code still counts",
	);
});

test("parentCallIds: explicit parent, derived parent, ancestors", () => {
	assert.deepEqual(parentCallIds("outer/1", "outer"), ["outer"]);
	assert.deepEqual(parentCallIds("outer/1"), ["outer"]);
	assert.deepEqual(parentCallIds("a/1/2"), ["a/1", "a"]);
	assert.deepEqual(parentCallIds("plain"), []);
	assert.deepEqual(parentCallIds(undefined), []);
});

test("gateToolCall: nested call judged by text before its parent (explain-first cause)", () => {
	const outer = (name = "codemode") => call("outer", name);
	const bare = fresh();
	noteAssistantMessage(bare, asst([outer()]));
	const blocked = gateToolCall("bash", { command: "sleep 31" }, bare, {
		toolCallId: "outer/1",
		parentToolCallId: "outer",
	});
	assert.ok(blocked?.reason.includes("[longcall-gate]"), "no text before the parent must block the nested call");
	assert.ok(
		gateToolCall("bash", { command: "sleep 31" }, bare, { toolCallId: "outer/1" }),
		"a <parent>/<n> id alone must find the parent too",
	);
	const explained = fresh();
	noteAssistantMessage(explained, asst([t(LONG), outer()]));
	// 같은 부모 아래 연속된 긴 중첩 호출은 부모 앞 설명 하나를 공유한다.
	for (const id of ["outer/1", "outer/2"]) {
		assert.equal(
			gateToolCall("bash", { command: "sleep 31" }, explained, {
				toolCallId: id,
				parentToolCallId: "outer",
			}),
			undefined,
			id,
		);
	}
	const orphan = fresh();
	noteAssistantMessage(orphan, asst([call("other")]));
	assert.equal(
		gateToolCall("bash", { command: "sleep 31" }, orphan, {
			toolCallId: "outer/1",
			parentToolCallId: "outer",
		}),
		undefined,
		"parent not found anywhere stays fail-open",
	);
});

test("gateToolCall: nested foreground wait stays blocked even when the parent is explained", () => {
	const outer = (name = "codemode") => call("outer", name);
	const explained = fresh();
	noteAssistantMessage(explained, asst([t(LONG), outer()]));
	const v = gateToolCall("bash", { command: "gh run watch 1", timeout: 2400 }, explained, {
		toolCallId: "outer/1",
		parentToolCallId: "outer",
	});
	assert.ok(v, "an explained nested foreground wait must still be blocked");
	assert.ok(String(v.reason).includes("bg_run"));
});

test("textBeforeCall: positions and fallbacks", () => {
	assert.equal(textBeforeCall([], "c1"), undefined, "empty blocks mean no evidence");
	assert.equal(textBeforeCall([{ kind: "toolcall", text: "", id: "c1" }], "c1"), "", "no text is found evidence");
	assert.equal(textBeforeCall([{ kind: "text", text: "a" }], "missing"), undefined);
	assert.equal(
		textBeforeCall(
			[
				{ kind: "text", text: "first" },
				{ kind: "toolcall", text: "", id: "c1" },
				{ kind: "text", text: "second" },
				{ kind: "toolcall", text: "", id: "c2" },
			],
			"c2",
		),
		"first\nsecond",
		"all text before the call counts, even text before an earlier call",
	);
	assert.equal(textBeforeCallFromBranch("not-an-array", "c1"), undefined);
	assert.equal(textBeforeCallFromBranch([{ role: "user", content: "hi" }], "c1"), undefined);
});

test("contentBlocks: thinking dropped, non-assistant ignored", () => {
	assert.equal(contentBlocks({ role: "user", content: "hi" }), undefined);
	assert.equal(contentBlocks(undefined), undefined);
	const blocks = contentBlocks(
		asst([t("a"), { type: "thinking", thinking: "x".repeat(50) }, call("c1"), { type: "toolCall", name: "bash" }]),
	);
	assert.deepEqual(blocks, [
		{ kind: "text", text: "a" },
		{ kind: "toolcall", text: "", id: "c1" },
		{ kind: "toolcall", text: "" },
	]);
	assert.deepEqual(contentBlocks({ role: "assistant", content: "plain" }), [{ kind: "text", text: "plain" }]);
});

test("noteAssistantMessage: assistant replaces, user clears, toolResult keeps", () => {
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG), call("c1")]));
	noteAssistantMessage(s, { role: "toolResult", toolCallId: "c1", toolName: "bash", content: "done", isError: false });
	assert.equal(s.blocks.length, 2, "a tool result must not wipe the explanation");
	noteAssistantMessage(s, { role: "user", content: "next" });
	assert.deepEqual(s.blocks, [], "a user message starts a new turn");
	assert.equal(noteAssistantMessage(s, "nope"), false);
});

test("branch fallback: missed streaming verdict still decides on evidence", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: "run it" } },
		{ type: "message", message: asst([t(LONG), call("c1")]) },
	];
	const s = fresh();
	assert.equal(
		gateToolCall("bash", { command: "sleep 31" }, s, { toolCallId: "c1", branch }),
		undefined,
		"the branch explanation must allow",
	);
	const bare = fresh();
	const blockedBare = gateToolCall("bash", { command: "gh run watch 1" }, bare, {
		toolCallId: "c1",
		branch: [{ role: "user", content: "run it" }, asst([call("c1")])],
	});
	assert.ok(blockedBare?.reason.includes("[longcall-gate]"), "the branch call with no text must be blocked");
});

test("branch fallback: an explained foreground wait stays blocked", () => {
	const branch = [
		{ type: "message", message: { role: "user", content: "run it" } },
		{ type: "message", message: asst([t(LONG), call("c1")]) },
	];
	const v = gateToolCall("bash", { command: "gh run watch 1" }, fresh(), { toolCallId: "c1", branch });
	assert.ok(v, "the branch explanation must not unblock a foreground wait");
	assert.ok(String(v.reason).includes("bg_run"));
});

test("branch fallback NEGATIVE: stale explanations and echoes stay out", () => {
	const stale = [
		asst([t(LONG), call("cold")]),
		{ role: "user", content: "again" },
		asst([call("c1")]),
	];
	const v = gateToolCall("bash", { command: "gh run watch 1" }, fresh(), { toolCallId: "c1", branch: stale });
	assert.ok(v, "only the last assistant message counts");
	const echo = [{ role: "user", content: LONG }, asst([call("c1")])];
	const v2 = gateToolCall("bash", { command: "gh run watch 1" }, fresh(), { toolCallId: "c1", branch: echo });
	assert.ok(v2, "a user echo is not an explanation");
});

test("fail-open: garbage never throws; foreground waits need no evidence to block", () => {
	const noEvidence = gateToolCall("bash", { command: "gh run watch 1" }, fresh(), {});
	assert.ok(noEvidence, "a foreground wait blocks even with no evidence");
	assert.ok(String(noEvidence.reason).includes("bg_run"));
	assert.ok(
		gateToolCall("bash", { command: "gh run watch 1" }, fresh(), { toolCallId: "missing" }),
		"a foreground wait blocks even when the call is untracked",
	);
	assert.equal(gateToolCall("bash", null, fresh(), {}), undefined);
	assert.equal(gateToolCall("bash", "gh run watch", fresh(), {}), undefined);
	assert.equal(gateToolCall("bash", { command: 42, timeout: "x" }, fresh(), {}), undefined);
	assert.equal(gateToolCall(undefined, undefined, fresh(), {}), undefined);
});

test("commandCauses: many short sleeps finish fast (linear scan)", () => {
	const command = "sleep 0 ".repeat(20000);
	const start = performance.now();
	assert.deepEqual(commandCauses(command), []);
	const elapsed = performance.now() - start;
	assert.ok(elapsed < 500, `took ${elapsed.toFixed(1)}ms`);
});

test("delta: earlier streamed text covers a second call in the same message", () => {
	const s = fresh();
	beginMessage(s);
	noteAssistantDelta(s, LONG.slice(0, 5));
	noteAssistantDelta(s, `${LONG.slice(5)} 기다린다`);
	s.blocks.push({ kind: "toolcall", text: "", id: "c1" });
	s.blocks.push({ kind: "toolcall", text: "", id: "c2" });
	assert.equal(
		gateToolCall("bash", { command: "sleep 40" }, s, { toolCallId: "c2" }),
		undefined,
		"the delta-tracked state uses the same all-earlier-text rule",
	);
});

test("delta: streamed text accumulates for the pending call", () => {
	const s = fresh();
	noteAssistantDelta(s, LONG.slice(0, 5));
	noteAssistantDelta(s, `${LONG.slice(5)} 기다린다`);
	noteAssistantDelta(s, 42);
	s.blocks.push({ kind: "toolcall", text: "", id: "c1" });
	assert.equal(gateToolCall("bash", { command: "sleep 31" }, s, { toolCallId: "c1" }), undefined);
	beginMessage(s);
	assert.deepEqual(s.blocks, []);
});

/** Wires the default export on a fake pi and returns handlers by event name. */
function wireDefault(env = {}) {
	const keys = ["PI_TASK_DEPTH", "XIEGENT_LONGCALL"];
	const saved = {};
	for (const k of keys) saved[k] = process.env[k];
	for (const k of keys) delete process.env[k];
	for (const k of Object.keys(env)) process.env[k] = env[k];
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	try {
		indexModule.default(pi);
	} finally {
		for (const k of keys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	}
	return { handlers };
}

const bashCall = (command, extra = {}) => ({ toolName: "bash", input: { command, ...extra } });

/**
 * Wires wireLongcallGate as a child (depth 1): today's warn-only behavior. The
 * ambient depth is not used, so these tests behave the same in a lead shell
 * (depth 0) and in CI.
 */
function wireWarnOnly() {
	const handlers = {};
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	indexModule.wireLongcallGate(pi, emptyGateState(), 1);
	return { handlers };
}

test("wiring: a bare long call runs with a warning, an explained one stays quiet", () => {
	const { handlers } = wireWarnOnly();
	assert.ok(Array.isArray(handlers.tool_call), "tool_call must be wired");
	assert.ok(Array.isArray(handlers.message_end), "message_end must be wired");
	assert.ok(Array.isArray(handlers.tool_result), "tool_result must be wired");
	const toolCall = handlers.tool_call[0];
	const notes = [];
	const ctx = { cwd: process.cwd(), ui: { notify: (text, level) => notes.push({ text, level }) } };
	// 추적된 호출 앞 텍스트가 없으면 경고하되 막지 않는다.
	handlers.message_end[0]({ message: asst([call("c1")]) });
	const warned = toolCall(
		{ toolName: "bash", input: { command: "gh run watch 1", timeout: 2400 }, toolCallId: "c1" },
		ctx,
	);
	assert.equal(warned, undefined, "a long call must never be blocked");
	assert.equal(notes.length, 1, "the warning goes to ui.notify");
	assert.equal(notes[0].level, "warning");
	assert.ok(notes[0].text.includes("[longcall-gate]"));
	assert.ok(notes[0].text.includes("bg_run"), "foreground waits must point at the background tool");
	const result = handlers.tool_result[0]({
		toolName: "bash",
		toolCallId: "c1",
		input: { command: "gh run watch 1" },
		content: [{ type: "text", text: "done" }],
		isError: false,
	});
	assert.equal(result.content.length, 2);
	assert.match(result.content[1].text, /\[longcall\] .*\[longcall-gate\]/);
	// 설명이 있으면 경고하지 않는다.
	handlers.before_agent_start[0]({});
	handlers.message_end[0]({ message: asst([t(LONG), call("c2")]) });
	const quiet = toolCall({ toolName: "bash", input: { command: "sleep 31" }, toolCallId: "c2" }, ctx);
	assert.equal(quiet, undefined);
	assert.equal(notes.length, 1, "an explained call warns nothing");
});

test("wiring: an explained foreground wait runs with a warning (no block)", () => {
	const { handlers } = wireWarnOnly();
	const toolCall = handlers.tool_call[0];
	const notes = [];
	const ctx = { cwd: process.cwd(), ui: { notify: (text, level) => notes.push({ text, level }) } };
	handlers.message_end[0]({ message: asst([t(LONG), call("c1")]) });
	const v = toolCall({ toolName: "bash", input: { command: "gh run watch 1" }, toolCallId: "c1" }, ctx);
	assert.equal(v, undefined, "a foreground wait must not be blocked either");
	assert.equal(notes.length, 1);
	assert.equal(notes[0].level, "warning");
});

test("wiring: one warning per agent run, a new run warns again", () => {
	const { handlers } = wireWarnOnly();
	const toolCall = handlers.tool_call[0];
	const notes = [];
	const ctx = { cwd: process.cwd(), ui: { notify: (text) => notes.push(text) } };
	handlers.before_agent_start[0]({});
	for (const id of ["c1", "c2"]) {
		handlers.message_end[0]({ message: asst([call(id)]) });
		const v = toolCall({ toolName: "bash", input: { command: "sleep 31" }, toolCallId: id }, ctx);
		assert.equal(v, undefined, `${id}: must not block`);
	}
	assert.equal(notes.length, 1, "the second long call in the same run warns nothing more");
	handlers.before_agent_start[0]({});
	handlers.message_end[0]({ message: asst([call("c3")]) });
	assert.equal(toolCall({ toolName: "bash", input: { command: "sleep 31" }, toolCallId: "c3" }, ctx), undefined);
	assert.equal(notes.length, 2, "a new run warns again");
});

test("wiring: a notify failure or a missing ui never blocks the call", () => {
	const { handlers } = wireWarnOnly();
	const toolCall = handlers.tool_call[0];
	handlers.message_end[0]({ message: asst([call("c1")]) });
	const broken = {
		ui: {
			notify: () => {
				throw new Error("no ui");
			},
		},
	};
	assert.equal(toolCall({ toolName: "bash", input: { command: "sleep 31" }, toolCallId: "c1" }, broken), undefined);
	const { handlers: h2 } = wireWarnOnly();
	h2.message_end[0]({ message: asst([call("c1")]) });
	assert.equal(h2.tool_call[0]({ toolName: "bash", input: { command: "sleep 31" }, toolCallId: "c1" }, {}), undefined);
});

test("wiring: branch fallback allows a missed streaming explanation", () => {
	const { handlers } = wireWarnOnly();
	const toolCall = handlers.tool_call[0];
	const ctx = {
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: { role: "user", content: "watch it" } },
				{ type: "message", message: asst([t(LONG), call("c9")]) },
			],
		},
	};
	assert.equal(toolCall(bashCall("sleep 31"), ctx), undefined, "no toolCallId: branch text counts");
	const ctxId = {
		sessionManager: {
			getBranch: () => [{ role: "user", content: "watch it" }, asst([t(LONG), call("c9")])],
		},
	};
	assert.equal(
		toolCall({ toolName: "bash", input: { command: "sleep 31" }, toolCallId: "c9" }, ctxId),
		undefined,
	);
});

test("wiring NEGATIVE: getBranch failure fails open", () => {
	const { handlers } = wireWarnOnly();
	handlers.message_end[0]({ message: asst([call("c1")]) });
	const toolCall = handlers.tool_call[0];
	const brokenCtx = {
		sessionManager: {
			getBranch: () => {
				throw new Error("no branch");
			},
		},
	};
	assert.equal(
		toolCall({ toolName: "bash", input: { command: "gh run watch 1" }, toolCallId: "c1" }, brokenCtx),
		undefined,
		"a getBranch exception must allow even with a bare tracked call",
	);
	const emptyCtx = {
		sessionManager: {
			getBranch: () => {
				throw new Error("no branch");
			},
		},
	};
	const { handlers: h2 } = wireWarnOnly();
	assert.equal(h2.tool_call[0](bashCall("gh run watch 1"), emptyCtx), undefined, "no evidence is fail-open");
});

test("[#177] only foreground bash consults the branch; polling is blocked before that lookup", () => {
	const toolCall = wireDefault().handlers.tool_call[0];
	let reads = 0;
	const ctx = { sessionManager: { getBranch: () => (++reads, [asst([t(LONG), call("c1")])]) } };
	for (let i = 0; i < 200; i++) assert.equal(toolCall({ toolName: "read", input: { path: "a.ts" } }, ctx), undefined);
	assert.equal(reads, 0);
	assert.equal(toolCall({ toolName: "bg_run", input: { command: "sleep 31" } }, ctx), undefined);
	assert.equal(toolCall(bashCall("sleep 31"), ctx)?.block, true);
	assert.equal(reads, 0);
	assert.equal(toolCall({ ...bashCall("npm test", { timeout: 60 }), toolCallId: "c1" }, ctx), undefined);
	assert.equal(reads, 1);
});

test("wiring: non-bash passes, short bash passes", () => {
	const { handlers } = wireWarnOnly();
	const toolCall = handlers.tool_call[0];
	assert.equal(toolCall({ toolName: "read", input: { path: "a.ts" } }, {}), undefined);
	assert.equal(toolCall(bashCall("git status"), {}), undefined);
});

test("XIEGENT_LONGCALL=off wires nothing", () => {
	const { handlers } = wireDefault({ XIEGENT_LONGCALL: "off" });
	assert.deepEqual(Object.keys(handlers), [], "off must register no handlers");
});

test("child sessions wire nothing", () => {
	const { handlers } = wireDefault({ PI_TASK_DEPTH: "1" });
	assert.deepEqual(Object.keys(handlers), [], "a child must register no handlers");
});

// --- R3: lead polling is blocked ----------------------------------------
// A lead (depth 0) foregound wait is blocked: foreground sleep total >= 5s,
// a while/until loop containing sleep (any duration), and gh run watch /
// gh pr checks --watch. Already backgrounded forms stay allowed. Children
// (depth >= 1) keep the warn-only behavior of the rest of this file.
const POLL_BLOCKED = [
	"sleep 28; tail x.log",
	"sleep 2; sleep 3",
	"sleep 1m",
	"while ! test -f x; do sleep 1; done",
	"until gh run view 1 | grep -q completed; do sleep 0.5; done",
	"gh pr checks 1 --watch && gh pr merge 1",
];
const POLL_ALLOWED = [
	"( sleep 30; gh pr merge 1 ) &",
	"sleep 0.5",
	"( gh pr checks 1 --watch && gh pr merge 1 ) > /tmp/a.log 2>&1 &",
];

/** The factory's tool_call handler wired at an explicit depth. */
function leadHandlers(depth) {
	const { handlers } = wireDefault({ PI_TASK_DEPTH: String(depth) });
	return handlers.tool_call[0];
}

test("R3 lead (depth 0): polling commands are blocked with bg_run advice", () => {
	for (const command of POLL_BLOCKED) {
		const toolCall = leadHandlers(0);
		const v = toolCall(bashCall(command, {}), {});
		assert.ok(v, `must block in the lead: ${command}`);
		assert.equal(v.block, true, command);
		assert.ok(String(v.reason).includes("bg_run("), `advice must point at bg_run: ${command}`);
		assert.ok(String(v.reason).includes("Do not poll with sleep or tail"), command);
	}
});

test("R3 lead (depth 0): backgrounded and short commands stay allowed", () => {
	for (const command of POLL_ALLOWED) {
		const toolCall = leadHandlers(0);
		assert.equal(toolCall(bashCall(command, {}), {}), undefined, command);
	}
});

test("R3 child (depth 1): the same polling commands are never blocked", () => {
	for (const command of POLL_BLOCKED) {
		// The default export registers nothing in a child, so the child path is
		// wireLongcallGate at depth 1 (today's warn-only behavior).
		const { emit } = wireInjected(1);
		const notes = [];
		const ctx = { ui: { notify: (text, level) => notes.push({ text, level }) } };
		assert.equal(emit("tool_call", bashEvent("c1", { command }), ctx), undefined, `a child must not block: ${command}`);
	}
});

test("R3 child (depth 1): a long-call polling command still warns once", () => {
	// The warn path itself is unchanged for children: a call that the gate
	// already judged long (gh run watch) still warns exactly once.
	const { emit } = wireInjected(1);
	const notes = [];
	const ctx = { ui: { notify: (text, level) => notes.push({ text, level }) } };
	assert.equal(emit("tool_call", bashEvent("c1", { command: "gh run watch 1" }), ctx), undefined);
	assert.equal(notes.length, 1);
	assert.equal(notes[0].level, "warning");
	assert.ok(notes[0].text.includes("[longcall-gate]"));
});

test("R3 lead: command words are judged, arguments are data", () => {
	// BLOCK: each has a foreground command word with a sleep/watch/gh wait.
	for (const command of [
		"sleep 5; true &",
		"timeout 60 bash -c 'until x; do sleep 1; done'",
		"watch -n 2 gh pr checks 1",
		"watch -n 5 ls",
		'bash -c "sleep 30"',
		'eval "sleep 10"',
		"gh pr checks 1 --watch=true",
		"sleep 5 &>/dev/null",
		"sleep 2 && sleep 3",
	]) {
		const toolCall = leadHandlers(0);
		const v = toolCall(bashCall(command, {}), {});
		assert.ok(v, `must block: ${command}`);
		assert.equal(v.block, true, command);
		assert.ok(String(v.reason).includes("bg_run("), `bg_run advice: ${command}`);
	}
});

test("R3 lead: arguments and backgrounded forms stay allowed", () => {
	for (const command of [
		"echo 'sleep 30'",
		"grep 'sleep 30' README.md",
		'echo "--watch"',
		"npm test -- --watch=false",
		"gh pr checks 1 --watch=false",
		"( sleep 30; gh pr merge 1 ) &",
		"( gh pr checks 1 --watch && gh pr merge 1 ) > /tmp/a.log 2>&1 &",
		"npm test",
		"sleep 0.5",
	]) {
		const toolCall = leadHandlers(0);
		assert.equal(toolCall(bashCall(command, {}), {}), undefined, command);
	}
});

test("R3 lead: for-loop bodies multiply, non-literal lists are unbounded", () => {
	// BLOCK: the loop body's sleep repeats. A literal list multiplies (6 x 1s),
	// a non-literal list ($(...), {1..N}) is unbounded.
	for (const command of [
		"for i in $(seq 100); do sleep 1; done",
		"for i in {1..100}; do sleep 1; done",
		"for i in 1 2 3 4 5 6; do sleep 1; done",
	]) {
		const toolCall = leadHandlers(0);
		const v = toolCall(bashCall(command, {}), {});
		assert.ok(v, `must block: ${command}`);
		assert.equal(v.block, true, command);
	}
	// ALLOW: 3 x 1s stays under the 5s lead limit.
	const toolCall = leadHandlers(0);
	assert.equal(toolCall(bashCall("for i in 1 2 3; do sleep 1; done", {}), {}), undefined);
});

test("R3 lead: command substitutions run wherever they appear", () => {
	// $(...) and backticks execute even inside arguments and double quotes.
	for (const command of ["$(sleep 10)", 'echo "$(sleep 10)"', "x=`sleep 10`"]) {
		const toolCall = leadHandlers(0);
		const v = toolCall(bashCall(command, {}), {});
		assert.ok(v, `must block: ${command}`);
		assert.equal(v.block, true, command);
	}
	// ALLOW: single-quoted text is literal data, not a substitution.
	const toolCall = leadHandlers(0);
	assert.equal(toolCall(bashCall("echo '$(sleep 10)'", {}), {}), undefined);
});

// --- Wiring-level regression tests ---------------------------------------
// Seam is injection, not env: wireLongcallGate(pi, state) with a fake pi
// and an explicit state. Events run in the real order: message_start ->
// message_update (snapshots / text deltas / toolcall partials) ->
// message_end -> tool_call.

/** Wires wireLongcallGate on a fake pi with injected state. */
function wireInjected(depth = 1) {
	const handlers = {};
	const state = emptyGateState();
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
	};
	indexModule.wireLongcallGate(pi, state, depth);
	const emit = (name, event, ctx = {}) => {
		let result;
		for (const handler of handlers[name] ?? []) result = handler(event, ctx);
		return result;
	};
	return { handlers, state, emit };
}

const bashEvent = (toolCallId, input, extra = {}) => ({ toolName: "bash", toolCallId, input, ...extra });

/** One assistant message through the real event order, then its tool call. */
function verdictFor(blocks, toolEvent, ctx = {}) {
	const { emit } = wireInjected();
	const notes = [];
	const runCtx = { ...ctx, ui: { notify: (text, level) => notes.push({ text, level }) } };
	emit("before_agent_start", {});
	emit("message_start", { message: asst([]) });
	for (let i = 0; i < blocks.length; i++) {
		emit("message_update", { message: asst(blocks.slice(0, i + 1)) });
	}
	emit("message_end", { message: asst(blocks) });
	const returned = emit("tool_call", toolEvent, runCtx);
	assert.equal(returned, undefined, "a long call must never be blocked");
	if (notes.length === 0) return undefined;
	return { reason: notes[0].text, level: notes[0].level, notes };
}

test("wiring lifecycle WARN: long calls with no explanation before them", () => {
	const cases = [
		["timeout 31, no text", [call("c1")], bashEvent("c1", { command: "ls -la", timeout: 31 })],
		["gh run watch, no text", [call("c1")], bashEvent("c1", { command: "gh run watch 1" })],
		["sleep 31, no text", [call("c1")], bashEvent("c1", { command: "sleep 31" })],
		["text only after the call", [call("c1"), t(LONG)], bashEvent("c1", { command: "gh run watch 1" })],
		["blank text only", [t("   \n  "), call("c1")], bashEvent("c1", { command: "gh run watch 1" })],
		["under 10 non-space chars", [t("짧다"), call("c1")], bashEvent("c1", { command: "sleep 31" })],
		[
			"thinking block only",
			[{ type: "thinking", thinking: `${LONG} ${LONG}` }, call("c1")],
			bashEvent("c1", { command: "gh run watch 1" }),
		],
	];
	for (const [name, blocks, event] of cases) {
		const v = verdictFor(blocks, event);
		assert.ok(v, name);
		assert.equal(v.level, "warning", name);
		assert.ok(v.reason.includes("[longcall-gate]"), name);
	}
});

test("wiring lifecycle WARN: text in a previous message only", () => {
	const { emit } = wireInjected();
	const notes = [];
	const ctx = { ui: { notify: (text, level) => notes.push({ text, level }) } };
	emit("before_agent_start", {});
	emit("message_start", { message: asst([]) });
	emit("message_update", { message: asst([t(LONG), call("old")]) });
	emit("message_end", { message: asst([t(LONG), call("old")]) });
	emit("message_start", { message: asst([]) });
	emit("message_update", { message: asst([call("c1")]) });
	emit("message_end", { message: asst([call("c1")]) });
	const v = emit("tool_call", bashEvent("c1", { command: "gh run watch 1" }), ctx);
	assert.equal(v, undefined, "a warning never blocks");
	assert.equal(notes.length, 1, "the previous message's text must not carry over");
	assert.ok(notes[0].text.includes("[longcall-gate]"));
});

test("wiring lifecycle WARN: bypass commands stay warned (raw match)", () => {
	for (const command of [
		'echo "$(echo "a # b")"; sleep 60',
		'nice "-n" 5 env -S "gh run watch 1"',
		'env "-S gh run watch 1"',
		"nice \"-n\" 5 bash <<EOF\nsleep 60\nEOF",
		"sleep infinity",
		"sleep 60; echo done",
		"(sleep 45)",
		"echo a; sleep 40",
		"sleep 1; sleep 60",
		"gh -R o/r run watch 1",
		'nice "-n" 5 gh run watch 1',
		'bash -c "gh run watch 1"',
		'sleep "31"',
		"sleep 0.6m",
		"sleep 1e2",
	]) {
		const v = verdictFor([call("c1")], bashEvent("c1", { command }));
		assert.ok(v, command);
		assert.ok(v.reason.includes("[longcall-gate]"), command);
	}
});

test("wiring lifecycle ALLOW: raw-match negatives pass", () => {
	for (const command of [
		"gh run list",
		"gh pr checks 57",
		"gh pr checks 57 -w",
		"gh -R o/r run list",
		"sleep 5",
		"sleep 30",
		"sleep 5; echo 60",
		"sleep 2; git log -n 50",
		"sleep 20 10",
		"sleep 1m30s",
		"sleep $N",
		"echo hello",
		"git status",
	]) {
		assert.equal(verdictFor([call("c1")], bashEvent("c1", { command })), undefined, command);
	}
});

test("wiring lifecycle: nested calls judged by the parent call (explain-first cause)", () => {
	const input = { command: "sleep 31" };
	const bare = verdictFor(
		[call("outer", "codemode")],
		bashEvent("outer/1", input, { parentToolCallId: "outer" }),
	);
	assert.ok(bare, "no text before the parent must warn on the nested call");
	assert.ok(bare.reason.includes("[longcall-gate]"));
	const derived = verdictFor([call("outer", "codemode")], bashEvent("outer/1", input));
	assert.ok(derived, "a <parent>/<n> id without parentToolCallId must warn too");
	const explained = verdictFor(
		[t(LONG), call("outer", "codemode")],
		bashEvent("outer/1", input, { parentToolCallId: "outer" }),
	);
	assert.equal(explained, undefined, "text before the parent covers the nested call");
	const orphan = verdictFor(
		[call("other")],
		bashEvent("outer/1", input, { parentToolCallId: "outer" }),
	);
	assert.equal(orphan, undefined, "parent not found anywhere stays fail-open");
});

test("wiring lifecycle: consecutive nested calls share the parent explanation", () => {
	// 결정 고정: 같은 부모 아래 연속된 긴 중첩 호출은 부모 앞 설명 하나를 공유한다.
	const { emit } = wireInjected();
	const blocks = [t(LONG), call("outer", "codemode")];
	emit("message_start", { message: asst([]) });
	emit("message_update", { message: asst(blocks) });
	emit("message_end", { message: asst(blocks) });
	for (const id of ["outer/1", "outer/2"]) {
		assert.equal(
			emit("tool_call", bashEvent(id, { command: "sleep 31" }, { parentToolCallId: "outer" })),
			undefined,
			id,
		);
	}
});

test("wiring lifecycle: nested call also resolved through the branch fallback", () => {
	const { emit } = wireInjected();
	const notes = [];
	const ctx = {
		sessionManager: {
			getBranch: () => [
				{ type: "message", message: { role: "user", content: "run it" } },
				{ type: "message", message: asst([call("outer", "codemode")]) },
			],
		},
		ui: { notify: (text, level) => notes.push({ text, level }) },
	};
	const v = emit(
		"tool_call",
		bashEvent("outer/1", { command: "gh run watch 1" }, { parentToolCallId: "outer" }),
		ctx,
	);
	assert.equal(v, undefined, "the warning never blocks");
	assert.equal(notes.length, 1, "the branch parent with no text must warn on the nested call");
	assert.ok(notes[0].text.includes("[longcall-gate]"));
});

test("wiring lifecycle ALLOW: explained, unparsable, and short calls pass", () => {
	const cases = [
		[
			"text before an earlier call covers the second call",
			[t(LONG), call("c1"), call("c2")],
			bashEvent("c2", { command: "sleep 40" }),
		],
		["explained timeout 240", [t(LONG), call("c1")], bashEvent("c1", { command: "ls -la", timeout: 240 })],
		["explained timeout wrapper 60", [t(LONG), call("c1")], bashEvent("c1", { command: "timeout 60 flutter test" })],
		["explained sleep 31", [t(LONG), call("c1")], bashEvent("c1", { command: "sleep 31" })],
		["sleep dollar-N is not a number", [call("c1")], bashEvent("c1", { command: "sleep $N" })],
		["short command", [call("c1")], bashEvent("c1", { command: "git status" })],
		["timeout 30 exactly", [call("c1")], bashEvent("c1", { command: "ls -la", timeout: 30 })],
	];
	for (const [name, blocks, event] of cases) {
		assert.equal(verdictFor(blocks, event), undefined, name);
	}
});

test("wiring lifecycle: text_delta streaming feeds the explanation", () => {
	const { state, emit } = wireInjected();
	const full = `${LONG} 기다린다`;
	emit("message_start", { message: asst([]) });
	emit("message_update", { assistantMessageEvent: { type: "text_start" } });
	emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: full.slice(0, 6) } });
	emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: full.slice(6) } });
	emit("message_update", { assistantMessageEvent: { type: "text_end", content: full } });
	assert.deepEqual(state.blocks, [{ kind: "text", text: full }], "deltas must accumulate without duplication");
	emit("message_update", {
		assistantMessageEvent: { type: "toolcall_end", partial: asst([t(full), call("c1")]) },
	});
	emit("message_end", { message: asst([t(full), call("c1")]) });
	assert.equal(emit("tool_call", bashEvent("c1", { command: "sleep 31" })), undefined);
});

test("wiring lifecycle WARN: streamed text under the minimum still warns", () => {
	const { state, emit } = wireInjected();
	const notes = [];
	const ctx = { ui: { notify: (text, level) => notes.push({ text, level }) } };
	emit("before_agent_start", {});
	emit("message_start", { message: asst([]) });
	emit("message_update", { assistantMessageEvent: { type: "text_start" } });
	emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "조" } });
	emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "금" } });
	emit("message_update", { assistantMessageEvent: { type: "text_end", content: "조금" } });
	assert.deepEqual(state.blocks, [{ kind: "text", text: "조금" }]);
	emit("message_end", { message: asst([t("조금"), call("c1")]) });
	assert.equal(emit("tool_call", bashEvent("c1", { command: "gh run watch 1" }), ctx), undefined);
	assert.equal(notes.length, 1);
	assert.ok(notes[0].text.includes("[longcall-gate]"));
});

// --- Foreground-always rules (Part A) ------------------------------------
// A foreground wait is blocked even with an explanation; only a backgrounded
// command passes. Each test below fails if the always-block is reverted:
// the pre-fix gate would allow the explained case (or block the backgrounded
// one), because it only applied the explain-first rule.

// The always-block reason recommends the background tool: the tool call is
// `bg_run({command: <cmd>, label: <name>})` and it says not to sleep or
// tail-poll (the completion notice comes to the lead).
const BG_RE = /bg_run\(\{command: .+, label: .+\}\).+Do not poll with sleep or tail/;

test("isBackgrounded: trailing & and setsid pass, && and plain do not", () => {
	for (const command of [
		"gh run watch 1 &",
		"gh run watch 1&",
		"nohup gh run watch 1 &",
		"( gh run watch 1 > /tmp/w.log 2>&1; echo EXIT=$? >> /tmp/w.log ) &",
		"setsid gh run watch 1",
		"sleep 31 &",
	]) {
		assert.equal(isBackgrounded(command), true, command);
	}
	for (const command of ["gh run watch 1", "gh run watch 1 &&", "sleep 31", "", "git status"]) {
		assert.equal(isBackgrounded(command), false, JSON.stringify(command));
	}
	assert.equal(isBackgrounded(undefined), false);
	assert.equal(isBackgrounded(42), false);
});

test("timeoutWrapperSeconds: parses the timeout N wrapper", () => {
	assert.equal(timeoutWrapperSeconds("timeout 1500 gh pr checks 5 --watch"), 1500);
	assert.equal(timeoutWrapperSeconds("timeout 1500 flutter build apk"), 1500);
	assert.equal(timeoutWrapperSeconds("timeout 20 flutter test"), 20);
	assert.equal(timeoutWrapperSeconds("timeout 600 gh run watch 1"), 600);
	assert.equal(timeoutWrapperSeconds("timeout --signal=KILL 60 cmd"), 60);
	assert.equal(timeoutWrapperSeconds("timeout 2m cmd"), 120);
	assert.equal(timeoutWrapperSeconds("ls -la"), undefined);
	assert.equal(timeoutWrapperSeconds(""), undefined);
});

test("hasWatchCommand: the watch command itself, not arguments", () => {
	for (const command of ["watch -n 5 ls", "foo; watch -n 1 ls", "(watch ls)", "while true; do watch ls; done"]) {
		assert.equal(hasWatchCommand(command), true, command);
	}
	for (const command of ["xgh watch 1", "echo watch", "gh run watch 1", "git status"]) {
		assert.equal(hasWatchCommand(command), false, command);
	}
});

test("totalSleepSeconds: sums sleeps across segments for polling loops", () => {
	assert.equal(totalSleepSeconds("sleep 60; sleep 70"), 130);
	assert.equal(
		totalSleepSeconds("while true; do gh run view 1; sleep 60; sleep 70; done"),
		Infinity,
		"a while loop repeats without a literal count: unbounded",
	);
	assert.equal(totalSleepSeconds("sleep 5"), 5);
	assert.equal(totalSleepSeconds("git status"), 0);
	assert.equal(totalSleepSeconds("sleep infinity"), Infinity);
});

test("loop accounting: for-in counts multiply, while/until are unbounded", () => {
	assert.equal(totalSleepSeconds("for i in 1 2 3 4 5; do sleep 30; done"), 150);
	assert.equal(totalSleepSeconds("for i in {1..5}; do sleep 30; done"), 150);
	assert.equal(totalSleepSeconds("for i in $(seq 5); do sleep 30; done"), 150);
	assert.equal(totalSleepSeconds("for i in $(seq 1 5); do sleep 30; done"), 150);
	assert.equal(totalSleepSeconds("for ((i=0;i<5;i++)); do sleep 30; done"), 150);
	assert.equal(totalSleepSeconds("for i in 1 2; do sleep 5; done"), 10, "2 x 5s stays short");
	assert.equal(totalSleepSeconds("while true; do sleep 10; done"), Infinity, "unbounded");
	assert.equal(totalSleepSeconds("until false; do sleep 3; done"), Infinity, "unbounded");
	assert.equal(totalSleepSeconds("for f in *.log; do sleep 20; done"), Infinity, "an unknown item count is unbounded");
	assert.equal(totalSleepSeconds("for ((i=0;i<N;i++)); do sleep 2; done"), Infinity, "a non-literal bound is unbounded");
	assert.equal(
		totalSleepSeconds("for a in 1 2; do for b in 1 2 3 4 5 6 7 8 9 10 11 12 13; do sleep 5; done; done"),
		130,
		"nested loops multiply",
	);
	assert.equal(totalSleepSeconds("for f in a b; do echo $f; done"), 0, "a loop without sleep adds nothing");
	assert.equal(totalSleepSeconds("for i in 1 2 3; do sleep 5; done; sleep 60"), 75, "outside sleeps stay as they were");
	assert.equal(totalSleepSeconds("for i in 1 2; do sleep 5; done &"), 0, "wholly backgrounded loops are not counted");
	assert.equal(totalSleepSeconds("(while true; do sleep 10; done) & ".trim()), 0, "backgrounded group");
});

test("BLOCK: loop waits repeat (for-in and unbounded while)", () => {
	for (const command of [
		"for i in 1 2 3 4 5; do sleep 30; done",
		"for i in {1..90}; do sleep 2; done",
		"for i in $(seq 90); do sleep 2; done",
		"for ((i=0;i<90;i++)); do sleep 2; done",
		"while true; do sleep 10; done",
		"until grep -q done x; do sleep 10; done",
	]) {
		const v = gateToolCall("bash", { command }, emptyGateState(), {});
		assert.ok(v, `must block: ${command}`);
		assert.ok(String(v.reason).includes("[longcall-gate]"), command);
		assert.match(String(v.reason), BG_RE, `background advice: ${command}`);
	}
});

test("ALLOW: short or backgrounded loops stay allowed", () => {
	for (const command of [
		"for f in a b; do echo $f; done",
		"for i in 1 2; do sleep 5; done",
		"(while true; do sleep 10; done) &",
		"while true; do sleep 10; done &",
		"for i in 1 2 3 4 5; do sleep 30; done &",
	]) {
		assert.equal(gateToolCall("bash", { command }, emptyGateState(), {}), undefined, command);
	}
});

test("findAlwaysBlockCause: foreground waits, and only they", () => {
	for (const [command, timeout] of [
		["gh run watch 1", undefined],
		["gh pr checks 57 --watch", undefined],
		["watch -n 5 ls", undefined],
		["sleep 60; sleep 70", undefined],
		["while true; do gh run view 1; sleep 60; sleep 70; done", undefined],
		["ls -la", 2400],
		["timeout 1500 flutter build apk", undefined],
		["sleep infinity", undefined],
	]) {
		assert.ok(findAlwaysBlockCause(command, timeout) !== undefined, `${command} ${timeout}`);
	}
	for (const [command, timeout] of [
		["gh pr checks 5", undefined],
		["timeout 20 flutter test", undefined],
		["sleep 5", undefined],
		["sleep 30", undefined],
		["ls -la", 240],
		["timeout 60 flutter test", undefined],
		["git status", undefined],
	]) {
		assert.equal(findAlwaysBlockCause(command, timeout), undefined, `${command} ${timeout}`);
	}
});

test("BLOCK rule 1: explanation does not unblock foreground waits", () => {
	for (const input of [
		{ command: "gh run watch 1" },
		{ command: "gh run watch 1", timeout: 2400 },
		{ command: "gh pr checks 57 --watch" },
		{ command: "watch -n 5 ls" },
		{ command: "sleep 60; sleep 70" },
		{ command: "while true; do gh run view 1; sleep 60; sleep 70; done" },
		{ command: "timeout 1500 gh pr checks 5 --watch" },
	]) {
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", input, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still block: ${JSON.stringify(input)}`);
		assert.ok(String(v.reason).includes("[longcall-gate]"), JSON.stringify(input));
		assert.match(String(v.reason), BG_RE, `background pattern: ${JSON.stringify(input)}`);
	}
});

test("BLOCK rule 2: tool timeout and timeout wrapper over 300 need background", () => {
	for (const input of [{ command: "ls -la", timeout: 2400 }, { command: "timeout 1500 flutter build apk" }]) {
		const bare = fresh();
		noteAssistantMessage(bare, asst([call("c1")]));
		const b = gateToolCall("bash", input, bare, { toolCallId: "c1" });
		assert.ok(b, `bare must block: ${JSON.stringify(input)}`);
		assert.match(String(b.reason), BG_RE, JSON.stringify(input));
		const explained = fresh();
		noteAssistantMessage(explained, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", input, explained, { toolCallId: "c1" });
		assert.ok(v, `explained must still block: ${JSON.stringify(input)}`);
		assert.match(String(v.reason), BG_RE, JSON.stringify(input));
	}
});

test("ALLOW rule 3: backgrounded forms pass with no explanation", () => {
	for (const command of [
		"gh run watch 1 &",
		"nohup gh run watch 1 &",
		"( gh run watch 1 > /tmp/w.log 2>&1; echo EXIT=$? >> /tmp/w.log ) &",
		"setsid gh run watch 1",
		"gh pr checks 57 --watch &",
		"watch -n 5 ls &",
		"sleep 60; sleep 70 &",
		"timeout 1500 flutter build apk &",
	]) {
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
	const s2 = fresh();
	noteAssistantMessage(s2, asst([call("c1")]));
	assert.equal(
		gateToolCall("bash", { command: "gh run watch 1 &", timeout: 2400 }, s2, { toolCallId: "c1" }),
		undefined,
		"a backgrounded call passes even with a big tool timeout",
	);
});

test("ALLOW negatives: no-watch gh and tiny wrappers pass; watch/timeout twins stay blocked", () => {
	for (const input of [{ command: "gh pr checks 5" }, { command: "timeout 20 flutter test" }, { command: "git status" }]) {
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", input, s, { toolCallId: "c1" }), undefined, JSON.stringify(input));
	}
	// The always-block twins of those negatives stay blocked even when explained.
	for (const input of [
		{ command: "gh pr checks 5 --watch" },
		{ command: "timeout 1500 flutter test" },
	]) {
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", input, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still block: ${JSON.stringify(input)}`);
		assert.match(String(v.reason), BG_RE, JSON.stringify(input));
	}
});

test("30-300 keeps the explain-first rule (bare blocks, explained passes)", () => {
	for (const input of [
		{ command: "ls -la", timeout: 240 },
		{ command: "timeout 60 flutter test" },
		{ command: "sleep 31" },
	]) {
		const bare = fresh();
		noteAssistantMessage(bare, asst([call("c1")]));
		const b = gateToolCall("bash", input, bare, { toolCallId: "c1" });
		assert.ok(b, `bare must block: ${JSON.stringify(input)}`);
		assert.ok(String(b.reason).includes("[longcall-gate]"), JSON.stringify(input));
		assert.doesNotMatch(String(b.reason), BG_RE, `30-300 uses the explain-first reason: ${JSON.stringify(input)}`);
		const explained = fresh();
		noteAssistantMessage(explained, asst([t(LONG), call("c1")]));
		assert.equal(gateToolCall("bash", input, explained, { toolCallId: "c1" }), undefined, JSON.stringify(input));
	}
});

test("wiring lifecycle WARN: explained foreground waits only warn", () => {
	for (const command of [
		"gh run watch 1",
		"gh pr checks 57 --watch",
		"watch -n 5 ls",
		"sleep 60; sleep 70",
		"timeout 1500 flutter build apk",
	]) {
		const v = verdictFor([t(LONG), call("c1")], bashEvent("c1", { command }));
		assert.ok(v, command);
		assert.match(String(v.reason), BG_RE, command);
	}
	const timeoutV = verdictFor([t(LONG), call("c1")], bashEvent("c1", { command: "ls -la", timeout: 2400 }));
	assert.ok(timeoutV, "explained timeout 2400");
	assert.match(String(timeoutV.reason), BG_RE, "explained timeout 2400");
});

test("wiring lifecycle ALLOW: backgrounded foreground waits pass with no explanation", () => {
	for (const command of ["gh run watch 1 &", "gh pr checks 57 --watch &", "watch -n 5 ls &", "sleep 60; sleep 70 &"]) {
		assert.equal(verdictFor([call("c1")], bashEvent("c1", { command })), undefined, command);
	}
});

// --- Per-element backgrounding -------------------------------------------
// A trailing `&` no longer blanks the gate: the pipeline/list element
// holding the always-block wait must itself be detached. `&` in a comment,
// a `;`-chained tail, `setsid -w`, and a later bare `wait` all stay
// foreground. `a && b &` backgrounds the whole and-list, so it passes.

test("isBackgrounded: comment and chain tricks stay foreground", () => {
	for (const command of [
		"gh run watch 1 # &",
		"gh run watch 1; echo done &",
		"setsid -w gh run watch 1",
		"setsid --wait gh run watch 1",
		"(gh run watch 1 > /tmp/a.log 2>&1) & wait",
		"(gh run watch 1 > /tmp/a.log 2>&1) & wait $!",
	]) {
		assert.equal(isBackgrounded(command), false, command);
	}
});

test("isBackgrounded: per-element backgrounding allows real background forms", () => {
	for (const command of [
		"gh run watch 1 && echo ok &",
		"( gh pr checks 5 --watch > /tmp/x.log 2>&1; echo EXIT=$? >> /tmp/x.log ) &",
		"nohup gh run watch 1 > /tmp/a 2>&1 &",
		"setsid gh run watch 1 > /tmp/a 2>&1 &",
		"gh run watch 1 | tee /tmp/w.log &",
	]) {
		assert.equal(isBackgrounded(command), true, command);
	}
});

test("BLOCK: fake-background foreground waits stay blocked with no explanation", () => {
	for (const command of [
		"gh run watch 1 # &",
		"gh run watch 1; echo done &",
		"setsid -w gh run watch 1",
		"(gh run watch 1 > /tmp/a.log 2>&1) & wait",
	]) {
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
		assert.ok(v, `must be blocked: ${command}`);
		assert.match(String(v.reason), BG_RE, command);
	}
});

test("BLOCK: explained fake-background foreground waits stay blocked", () => {
	for (const command of ["gh run watch 1; echo done &", "setsid -w gh run watch 1", "gh run watch 1 # &"]) {
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still block: ${command}`);
		assert.match(String(v.reason), BG_RE, command);
	}
});

test("ALLOW: genuinely backgrounded waits pass with no explanation", () => {
	for (const command of [
		"gh run watch 1 && echo ok &",
		"( gh pr checks 5 --watch > /tmp/x.log 2>&1; echo EXIT=$? >> /tmp/x.log ) &",
		"nohup gh run watch 1 > /tmp/a 2>&1 &",
		"setsid gh run watch 1 > /tmp/a 2>&1 &",
	]) {
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
});

// --- Round-2 review probes -------------------------------------------------
// `setsid` detaches only the simple command it prefixes: any other
// always-block element in the same list/pipeline must itself be backgrounded.
// A pipeline element is foreground unless the whole pipeline ends with `&`.

test("BLOCK (round-2): setsid detaches only its own command", () => {
	for (const command of ["setsid true && gh run watch 1", "setsid true | gh run watch 1"]) {
		const bare = fresh();
		noteAssistantMessage(bare, asst([call("c1")]));
		assert.ok(
			gateToolCall("bash", { command }, bare, { toolCallId: "c1" }),
			`bare must be blocked: ${command}`,
		);
		const explained = fresh();
		noteAssistantMessage(explained, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", { command }, explained, { toolCallId: "c1" });
		assert.ok(v, `explained must still be blocked: ${command}`);
		assert.match(String(v.reason), BG_RE, command);
	}
	for (const command of ["setsid gh run watch 1", "gh run watch 1 & disown"]) {
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
});

	test("totalSleepSeconds: sums every foreground sleep, backgrounded ones do not count", () => {
	assert.equal(totalSleepSeconds("sleep 60; sleep 30; sleep 30; sleep 30"), 150);
	assert.equal(totalSleepSeconds("sleep 60; sleep 70 &"), 60);
	assert.equal(totalSleepSeconds("sleep 60 & sleep 70"), 70);
	assert.equal(totalSleepSeconds("sleep 60 && sleep 70 &"), 0);
	assert.equal(totalSleepSeconds("setsid sleep 200 && sleep 5"), 5);
	const s = fresh();
	noteAssistantMessage(s, asst([t(LONG), call("c1")]));
	const v = gateToolCall(
		"bash",
		{ command: "sleep 60; sleep 30; sleep 30; sleep 30" },
		s,
		{ toolCallId: "c1" },
	);
	assert.ok(v, "explained 150s of foreground sleep must still be blocked");
	assert.match(String(v.reason), BG_RE);
});

test('BLOCK: setsid "-w" (quoted) still waits', () => {
	for (const command of [
		'setsid "-w" gh run watch 1',
		"setsid '-w' gh run watch 1",
		'setsid "-fw" gh run watch 1',
		'setsid "--wait" gh run watch 1',
	]) {
		assert.equal(isBackgrounded(command), false, command);
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.ok(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), `must be blocked: ${command}`);
	}
});

// A pipeline element is foreground unless the whole pipeline ends with `&`, and
// `setsid` detaches only the simple command it prefixes, so every other
// always-block element in the same list/pipeline needs its own detach.
test("BLOCK (round-2): every list element needs its own backgrounding", () => {
	for (const command of [
		"setsid true | gh run watch 1",
		"gh run watch 1 | tee /tmp/w.log",
		"gh run watch 1 | setsid true",
		"setsid true && gh pr checks 5 --watch",
		"setsid true; gh run watch 1",
		"gh run watch 1 > /tmp/x 2>&1",
	]) {
		assert.equal(isBackgrounded(command), false, command);
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still be blocked: ${command}`);
		assert.match(String(v.reason), BG_RE, command);
	}
	for (const command of [
		"gh run watch 1 | tee /tmp/w.log &",
		"setsid true && gh run watch 1 &",
		"setsid true && setsid gh run watch 1",
	]) {
		assert.equal(isBackgrounded(command), true, command);
	}
});

// `( ... ) &` and `{ ...; } &` background everything inside, even when the
// group is one element of an and-list. Splitting the group body on `;` must
// not make the inner command look foreground.
test("ALLOW (round-2): a backgrounded group detaches what is inside it", () => {
	for (const command of [
		"true && { gh run watch 1; } &",
		"true && ( gh run watch 1 ) &",
		"cd repo && ( gh run watch 1 > /tmp/a.log 2>&1; echo EXIT=$? >> /tmp/a.log ) &",
		"cd repo && { gh run watch 1 > /tmp/a 2>&1; } &",
	]) {
		assert.equal(isBackgrounded(command), true, command);
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
	for (const command of ["cd repo && { gh run watch 1; }", "true && { gh run watch 1; }"]) {
		assert.equal(isBackgrounded(command), false, command);
	}
	assert.equal(totalSleepSeconds("cd repo && { sleep 200; } &"), 0);
	assert.equal(totalSleepSeconds("cd repo && ( sleep 200; sleep 200 ) &"), 0);
	assert.equal(totalSleepSeconds("cd repo && { sleep 200; }"), 200);
});

// The guard's own template is `( cmd > /tmp/x.log 2>&1; echo EXIT=$? >> /tmp/x.log ) &`,
// and real callers write the group's output redirection AFTER the closing
// paren: `( ... ) > /dev/null 2>&1 &`. That redirection sits between `)` and
// `&`, so the group (and its body) must still count as backgrounded, and
// `&>`/`>&` are redirections, not a backgrounding `&`.
const REAL_FALSE_POSITIVE =
	"( cd /c/Users/alice/xiegent && gh pr checks 68 --watch --fail-fast > /tmp/pr68.log 2>&1 " +
	"&& gh pr merge 68 --merge >> /tmp/pr68.log 2>&1; echo EXIT=$? >> /tmp/pr68.log ) " +
	"> /dev/null 2>&1 &\necho started";

test("isBackgrounded: a group followed by redirections and & is backgrounded", () => {
	for (const command of [
		"( gh pr checks 1 --watch ) &",
		"( gh pr checks 1 --watch ) > /tmp/log 2>&1 &",
		"( gh pr checks 1 --watch ) > /dev/null 2>&1 &\necho started",
		"cd x && ( gh pr checks 1 --watch ) & sleep 1; echo ok",
		"{ gh pr checks 1 --watch; } > /tmp/log 2>&1 &",
		REAL_FALSE_POSITIVE,
	]) {
		assert.equal(isBackgrounded(command), true, command);
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
});

test("BLOCK: groups without a backgrounding & stay foreground", () => {
	for (const command of [
		"( gh pr checks 1 --watch )",
		"( gh pr checks 1 --watch ) > /tmp/log 2>&1 && echo x",
		"gh pr checks 1 --watch & wait",
		"( gh pr checks 1 --watch ) &\nwait",
		"( gh pr checks 1 --watch ) & gh pr checks 2 --watch",
		"echo '( x ) &'; gh pr checks 1 --watch",
		"( gh pr checks 1 --watch ) &> /tmp/log",
		"( gh pr checks 1 --watch ) >& /tmp/log",
		"{ gh pr checks 1 --watch; } >& /tmp/log",
		'( gh pr checks 1 --watch ) > "a&b"',
		"( gh pr checks 1 --watch ) > /tmp/log 2>&1",
	]) {
		assert.equal(isBackgrounded(command), false, command);
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still be blocked: ${command}`);
		assert.ok(String(v.reason).includes("Foreground wait call"), command);
		assert.ok(String(v.reason).includes("bg_run("), `background tool advice: ${command}`);
	}
});

test("BLOCK: a redirection target's own & is not a background operator", () => {
	// Only a simple target word (plain allowlisted chars, or one quoted span
	// without $ ` \ inside) is understood. Anything else — ANSI-C $'..',
	// ${...}, $(...), backticks, process substitution, a stray `&` inside the
	// target — fails CLOSED: the command is not backgrounded. Every case goes
	// through the real gate entry as well.
	for (const command of [
		String.raw`( gh run watch 1 ) > "a\" & b"`,
		String.raw`( gh run watch 1 ) > "$( : "x & y"; echo /dev/null)"`,
		"( gh run watch 1 ) > 'a & b'",
		"( gh run watch 1 ) > `echo & `",
		String.raw`( gh run watch 1 ) > $'a\' & b'`,
		"( gh run watch 1 ) > ${x:-$( : } & echo /dev/null)}",
		"( gh run watch 1; echo done ) > >(cat) &",
		'( gh run watch 1 ) > "unterminated &',
		String.raw`( gh run watch 1 ) > "a\" & b" 2>&1`,
	]) {
		assert.equal(isBackgrounded(command), false, command);
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still be blocked: ${command}`);
		assert.ok(String(v.reason).includes("Foreground wait call"), command);
	}
	// A simple target word (plain or plainly quoted) followed by a top-level `&`
	// still backgrounds the group.
	for (const command of [
		'( gh run watch 1 ) > "/tmp/a b.log" 2>&1 &',
		"( gh run watch 1 ) > 'a & b' &",
		"( gh run watch 1 ) > /tmp/a.log &",
	]) {
		assert.equal(isBackgrounded(command), true, command);
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
	// HEAD behaviour kept: a `&` outside every quote still backgrounds even when
	// an earlier quote contains a bare `${` (the round-2 masking broke this).
	assert.equal(isBackgrounded("echo '${'; gh run watch 1 &"), true);
	// HEAD sleep accounting kept: ${...} with a nested $(...) is not masked away.
	assert.equal(totalSleepSeconds("unset x; echo ${x:-$(sleep 121&&true)}"), 121);
});

// The guard's own template background a bare `sleep`, so the no-always-cause
// branch must judge each element that is itself long: `( sleep 121 ... ) > ... &`
// separates that element, while a foreground long element in the same command
// still keeps the whole call foreground.
const BG_TEMPLATE_SLEEP =
	"( sleep 121 > /tmp/x.log 2>&1; echo EXIT=$? >> /tmp/x.log ) > /dev/null 2>&1 &\necho started";

function assertBlockedNoExplanation(command, why) {
	const s = fresh();
	noteAssistantMessage(s, asst([call("c1")]));
	const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
	assert.ok(v, `must block (${why}): ${command}`);
}

test("ALLOW: a bare long sleep is backgrounded per element (guard template)", () => {
	for (const command of [
		BG_TEMPLATE_SLEEP,
		BG_TEMPLATE_SLEEP.replace("sleep 121", "sleep infinity"),
		"( sleep 121 ) > /tmp/a.log 2>&1 & echo started",
	]) {
		assert.equal(isBackgrounded(command), true, command);
		const s = fresh();
		noteAssistantMessage(s, asst([call("c1")]));
		assert.equal(gateToolCall("bash", { command }, s, { toolCallId: "c1" }), undefined, command);
	}
});

test("BLOCK: a foreground long element keeps the whole command foreground", () => {
	for (const command of [
		"( sleep 1 ) & sleep 200; echo x",
		"sleep 200 & wait",
		"( sleep 121 ) &\nwait",
		"( sleep 121 ) & timeout 100 make",
		"echo a; sleep 60",
		// 짧은 포그라운드 sleep도 합쳐 30초를 넘으면 원소별 허용이 아니라 옛 규칙이다.
		"sleep 25; sleep 25; ( sleep 121 ) & echo started",
		"for i in 1 2 3; do sleep 20; done; ( sleep 121 ) & echo started",
	]) {
		assert.equal(isBackgrounded(command), false, command);
		assertBlockedNoExplanation(command, "foreground long element");
	}
});

// A `&` inside an unmatched `${` in the same segment is not a background
// operator: the splitter cuts at it, so the piece ends with `&` and would look
// detached. Fail closed instead.
test("BLOCK: an & inside an unmatched ${ is not a background operator", () => {
	for (const command of ["( gh run watch 1 ) > /tmp/${x:-a & b}", "gh run watch 1 ${x:-a & b}"]) {
		assert.equal(isBackgrounded(command), false, command);
		assertBlockedNoExplanation(command, "${...} hides the &");
	}
	const real = fresh();
	noteAssistantMessage(real, asst([call("c1")]));
	for (const command of ["echo ${HOME} && gh pr checks 1 --watch > /tmp/x.log 2>&1 &"]) {
		assert.equal(isBackgrounded(command), true, command);
		assert.equal(gateToolCall("bash", { command }, real, { toolCallId: "c1" }), undefined, command);
	}
	// HEAD behaviour kept: an earlier quoted `${` does not hide a later `&`.
	assert.equal(isBackgrounded("echo '${'; gh run watch 1 &"), true);
});

test("hasWatchCommand: leading blanks and parser positions", () => {
	for (const command of [
		"  watch -n 1 ls",
		"\twatch -n 1 ls",
		"\nwatch -n 1 ls",
		"foo && watch -n 1 ls",
		"foo | watch -n 1 ls",
		"(watch -n 1 ls)",
		"env FOO=1 watch -n 1 ls",
		"nice -n 5 watch -n 1 ls",
		"timeout 60 watch -n 1 ls",
		"command watch -n 1 ls",
		"sudo watch -n 1 ls",
	]) {
		assert.equal(hasWatchCommand(command), true, JSON.stringify(command));
	}
	for (const command of ["  watch -n 1 ls", "timeout 60 watch -n 1 ls", "command watch -n 1 ls"]) {
		const s = fresh();
		noteAssistantMessage(s, asst([t(LONG), call("c1")]));
		const v = gateToolCall("bash", { command }, s, { toolCallId: "c1" });
		assert.ok(v, `explained must still be blocked: ${command}`);
		assert.match(String(v.reason), BG_RE, command);
	}
});
