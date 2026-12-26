// Tests for xiegent-replycheck (extensions/xiegent-review/replycheck/):
// the lead's FINAL reply of each user turn is checked at agent_settled and at
// most one corrective follow-up user message is sent so the lead fixes it next.
// Pure logic lives in replycheck.ts (no pi imports); wiring lives in the
// default export of index.ts. Modules are loaded with dynamic import: a failing
// import must fail the test.
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOGIC_PATH = path.join(HERE, "..", "extensions", "xiegent-review", "replycheck", "replycheck.ts");
const INDEX_PATH = path.join(HERE, "..", "extensions", "xiegent-review", "replycheck", "index.ts");
const WAKE_PATH = path.join(HERE, "..", "extensions", "shared", "wake-state.ts");

const logic = await import(pathToFileURL(LOGIC_PATH).href);
const indexModule = await import(pathToFileURL(INDEX_PATH).href);
const wakeState = await import(pathToFileURL(WAKE_PATH).href);
const {
	REPLYCHECK_MARKER,
	LANG_FOLLOWUP,
	PERM_FOLLOWUP,
	MIN_LETTERS,
	HANGUL_MIN_SHARE,
	stripForLangCheck,
	needsKoreanRewrite,
	userAskedOtherLanguage,
	isPermissionAsk,
	hasIrreversible,
	decideFollowup,
	isTelegramPrompt,
	settledTurn,
	UNSTARTED_BODY,
	hasUnstartedAgentList,
	stripCodeAndQuotes,
	checkReply,
	followupFor,
	DEFERRED_BODY,
	isDeferredToLater,
} = logic;
const COMBINED_FOLLOWUP = LANG_FOLLOWUP + PERM_FOLLOWUP.slice(REPLYCHECK_MARKER.length);
const UNSTARTED_FOLLOWUP = `${REPLYCHECK_MARKER} ${UNSTARTED_BODY}`;
const DEFERRED_FOLLOWUP = `${REPLYCHECK_MARKER} ${DEFERRED_BODY}`;

const ENGLISH =
	"Here is a summary of the work done in this session. All existing tests still pass without any change.";
const KOREAN =
	"작업이 모두 완료되었습니다. 기존 테스트를 전부 실행했고 모두 통과했습니다. " +
	"변경된 파일 목록과 실행 결과는 아래에 정리했습니다. 추가로 확인할 사항이 있으면 알려주세요.";

const user = (content) => ({ role: "user", content });
const asst = (content) => ({ role: "assistant", content });

/** Wires the default export on a fake pi and returns handlers plus sent messages. */
function wire(env = {}) {
	const keys = ["PI_TASK_DEPTH", "XIEGENT_REPLYCHECK"];
	const saved = {};
	for (const k of keys) saved[k] = process.env[k];
	for (const k of keys) delete process.env[k];
	for (const k of Object.keys(env)) process.env[k] = env[k];
	const handlers = {};
	const sent = [];
	const pi = {
		on: (name, handler) => {
			(handlers[name] ??= []).push(handler);
			return () => {};
		},
		sendUserMessage: (message) => {
			sent.push(message);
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
	const emit = (name, event, ctx) => {
		let result;
		for (const handler of handlers[name] ?? []) result = handler(event, ctx);
		return result;
	};
	return { handlers, sent, emit };
}

const settled = (branch) => ({
	ctx: { sessionManager: { getBranch: () => branch } },
});

test("constants: marker and follow-up messages", () => {
	assert.equal(REPLYCHECK_MARKER, "[xiegent-replycheck]");
	assert.equal(
		LANG_FOLLOWUP,
		"[xiegent-replycheck] Your last reply to the user was not in Korean. Rewrite the same content in Korean.",
	);
	assert.match(LANG_FOLLOWUP, /\bKorean\b/);
	assert.equal(
		PERM_FOLLOWUP,
		"[xiegent-replycheck] Proceed with reversible follow-up work without asking. If a user decision is strictly needed, ask once using ask_user with reasons and a recommendation.",
	);
	assert.ok(COMBINED_FOLLOWUP.startsWith("[xiegent-replycheck] "));
	assert.ok(COMBINED_FOLLOWUP.includes("Rewrite the same content in Korean."));
	assert.ok(COMBINED_FOLLOWUP.includes("Proceed with reversible follow-up work without asking."));
	assert.equal(MIN_LETTERS, 40);
	assert.equal(HANGUL_MIN_SHARE, 0.3);
});

test("English reply triggers one Korean follow-up", () => {
	const { handlers, sent, emit } = wire({});
	assert.ok(Array.isArray(handlers.agent_settled), "agent_settled must be wired");
	const { ctx } = settled([user("테스트 결과를 요약해줘"), asst(ENGLISH)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [LANG_FOLLOWUP]);
});

test("Korean reply triggers nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("테스트 결과를 요약해줘"), asst(KOREAN)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("English reply when the user asked in English triggers nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("이번 결과는 영어로 답해줘"), asst(ENGLISH)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("code-heavy Korean reply triggers nothing", () => {
	const code = "const x = 1;\n".repeat(60);
	const reply = `완료했습니다.\n\`\`\`ts\n${code}\`\`\`\n위 코드를 확인해 주세요.`;
	const { sent, emit } = wire({});
	const { ctx } = settled([user("이 코드 설명해줘"), asst(reply)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("short English reply triggers nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("됐어?"), asst("OK, done.")]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("irreversible question triggers nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("배포 준비됐어?"), asst("배포 준비가 모두 끝났습니다. 다음: 배포할까?")]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("reversible question triggers the permission follow-up", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([
		user("테스트가 부족한 것 같아"),
		asst("테스트가 부족한 것 같습니다. 다음에는 테스트 추가할까?"),
	]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [PERM_FOLLOWUP]);
});

test("both violations send one combined message", () => {
	const { sent, emit } = wire({});
	const reply = `${ENGLISH} Should I add more unit tests?`;
	const { ctx } = settled([user("테스트 결과를 요약해줘"), asst(reply)]);
	emit("agent_settled", {}, ctx);
	assert.equal(sent.length, 1, "both violations must produce exactly one message");
	assert.equal(sent[0], COMBINED_FOLLOWUP);
});

test("the caused turn never triggers a second follow-up", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("테스트 결과를 요약해줘"), asst(ENGLISH), user(LANG_FOLLOWUP), asst(ENGLISH)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [], "the follow-up turn must not trigger again");
});

test("wrapped branch entries are unwrapped", () => {
	const { sent, emit } = wire({});
	const branch = [
		{ type: "message", message: user("테스트 결과를 요약해줘") },
		{ type: "message", message: asst(ENGLISH) },
	];
	const { ctx } = settled(branch);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [LANG_FOLLOWUP]);
});

test("block-array assistant content is judged on text blocks only", () => {
	const { sent, emit } = wire({});
	const content = [
		{ type: "text", text: ENGLISH },
		{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
	];
	const { ctx } = settled([user("테스트 결과를 요약해줘"), asst(content)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [LANG_FOLLOWUP]);
});

test("getBranch failure sends nothing and never throws", () => {
	const { sent, emit } = wire({});
	const ctx = {
		sessionManager: {
			getBranch: () => {
				throw new Error("no branch");
			},
		},
	};
	assert.doesNotThrow(() => emit("agent_settled", {}, ctx));
	assert.deepEqual(sent, []);
});

test("XIEGENT_REPLYCHECK=off wires nothing", () => {
	const { handlers } = wire({ XIEGENT_REPLYCHECK: "off" });
	assert.deepEqual(Object.keys(handlers), [], "off must register no handlers");
});

test("child sessions wire nothing", () => {
	const { handlers } = wire({ PI_TASK_DEPTH: "1" });
	assert.deepEqual(Object.keys(handlers), [], "a child must register no handlers");
});

test("pure: strip removes fences, inline code, URLs, paths, table rows", () => {
	const stripped = stripForLangCheck(
		["보라", "```ts", "const hello = 'world';", "```", "`inline-code`", "https://example.com/a", "docs/foo.ts", "| a | `b` |"].join(
			"\n",
		),
	);
	assert.ok(!stripped.includes("hello"), "fenced code must go");
	assert.ok(!stripped.includes("inline-code"), "inline code must go");
	assert.ok(!stripped.includes("example.com"), "URLs must go");
	assert.ok(!stripped.includes("docs/foo.ts"), "paths must go");
	assert.ok(!stripped.includes("| a |"), "table rows must go");
	assert.ok(stripped.includes("보라"), "prose must stay");
});

test("pure: letter threshold and Hangul share", () => {
	assert.equal(needsKoreanRewrite("OK, done."), false, "short replies are never judged");
	assert.equal(needsKoreanRewrite(ENGLISH), true);
	assert.equal(needsKoreanRewrite(KOREAN), false);
	assert.equal(needsKoreanRewrite(123), false, "non-strings are fail-closed to false");
});

test("pure: other-language requests", () => {
	assert.equal(userAskedOtherLanguage("이번 결과는 영어로 답해줘"), true);
	assert.equal(userAskedOtherLanguage("in English please"), true);
	assert.equal(userAskedOtherLanguage("테스트 결과를 요약해줘"), false);
});

const COMMIT_LINE = "fix(memory): share project storage across checkouts and worktrees";

test("English commit message asked for in Korean triggers nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("영문 커밋 메시지만 출력해줘"), asst(COMMIT_LINE)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("Korean reply quoting a long English log triggers nothing", () => {
	const reply =
		"실패 로그는 아래와 같습니다. 원인은 설정 파일을 읽지 못해서입니다. " +
		"아래 로그를 자세히 보면 원인이 아주 분명하게 드러납니다.\n" +
		"> Error: failed to load the configuration file from disk repeatedly\n".repeat(5) +
		"위 로그를 확인하고 설정을 고치면 문제가 해결됩니다.";
	const { sent, emit } = wire({});
	const { ctx } = settled([user("왜 실패했어?"), asst(reply)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("Telegram-originated English reply triggers nothing (no safe same-target routing)", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("[telegram] 테스트 결과를 요약해줘"), asst(ENGLISH)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [], "a follow-up would be delivered to the assigned/default target, not this chat/thread");
});

test("Telegram-originated reversible question triggers nothing either", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([
		user("[telegram] 테스트가 부족한 것 같아"),
		asst("테스트가 부족한 것 같습니다. 다음에는 테스트 추가할까?"),
	]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

test("aborted run triggers nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("테스트 결과를 요약해줘"), asst(ENGLISH)]);
	emit("agent_settled", { aborted: true }, ctx);
	assert.deepEqual(sent, []);
});

test("errored or aborted assistant message triggers nothing", () => {
	for (const stopReason of ["error", "aborted"]) {
		const { sent, emit } = wire({});
		const { ctx } = settled([
			user("테스트 결과를 요약해줘"),
			{ role: "assistant", content: ENGLISH, stopReason },
		]);
		emit("agent_settled", {}, ctx);
		assert.deepEqual(sent, [], `stopReason=${stopReason} must not be judged`);
	}
});

test("no assistant reply after the latest user message judges nothing (old reply is not current)", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([
		user("테스트 결과를 요약해줘"),
		asst(ENGLISH),
		user("새로운 작업을 한국어로 시작해줘"),
	]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [], "the earlier English reply must not restart work after a cancelled new task");
});

test("pure: foreign-language and artifact requests are recognised", () => {
	for (const prompt of [
		"영문 커밋 메시지만 출력해줘",
		"영어 버전도 만들어줘",
		"英語で書いて",
		"일본어판으로 줘",
		"일문으로 작성해줘",
		"English only please",
		"커밋 메시지 하나만 줘",
	]) {
		assert.equal(userAskedOtherLanguage(prompt), true, prompt);
	}
	assert.equal(userAskedOtherLanguage("테스트 결과를 요약해줘"), false);
});

test("pure: short single-line artifacts are not judged as non-Korean prose", () => {
	assert.equal(decideFollowup(COMMIT_LINE, "뭐라고 쓸까?"), undefined, "conventional commit line");
	assert.equal(
		decideFollowup("npm run test -- --test-name-pattern replycheck-conventional-commit", "명령어만 줘"),
		undefined,
		"command line",
	);
	assert.equal(
		decideFollowup("share-project-storage-across-checkouts-and-worktrees", "이름만 줘"),
		undefined,
		"identifier slug",
	);
	assert.equal(needsKoreanRewrite(ENGLISH), true, "short English prose is still judged");
	assert.equal(decideFollowup(ENGLISH, "테스트 결과를 요약해줘"), LANG_FOLLOWUP, "real case still triggers");
});

test("pure: strip finds every path and file name, and stays fast on 50,000 characters without a separator", () => {
	for (const [text, left] of [
		["src/a.ts", " "], ["보라 a/b//c/d 끝", "보라  //  끝"], ["a.ts-foo.js", "  "], ["x a.ts~b.json-c.md y", "x     y"],
		["a.b.c", " .c"], ["-a.ts", " "], ["a.abcdef", "a.abcdef"], ["../lib/x", " "], ["a/", "a/"], ["é.ts é/b", "é.ts é/b"],
	]) assert.equal(stripForLangCheck(text), left, text);
	for (const unit of ["A", "a-", "eyJ-", "a.", "1.", "~a", "."]) {
		const started = performance.now();
		stripForLangCheck(unit.repeat(50_000 / unit.length));
		assert.ok(performance.now() - started < 1_000, unit);
	}
});

test("pure: strip removes blockquotes, indented code, and log/stack lines", () => {
	const stripped = stripForLangCheck(
		[
			"> quoted english log line here",
			"    const indented = 'english code';",
			"2026-11-05T10:00:00 ERROR something failed badly",
			"at main (app.js:10:5)",
			"보라",
		].join("\n"),
	);
	assert.ok(!stripped.includes("quoted"), "blockquote lines must go");
	assert.ok(!stripped.includes("indented"), "indented code must go");
	assert.ok(!stripped.includes("something failed"), "timestamped log lines must go");
	assert.ok(!stripped.includes("main"), "stack frames must go");
	assert.ok(stripped.includes("보라"), "prose must stay");
});

test("pure: telegram prompt detection", () => {
	assert.equal(isTelegramPrompt("[telegram] 안녕"), true);
	assert.equal(isTelegramPrompt("[telegram]\n안녕"), true);
	assert.equal(isTelegramPrompt("[telegram|chat:123] 안녕"), true);
	assert.equal(isTelegramPrompt("테스트 결과를 요약해줘"), false);
	assert.equal(isTelegramPrompt(123), false);
	assert.equal(decideFollowup(ENGLISH, "[telegram] 테스트 결과를 요약해줘"), undefined);
});

test("pure: settledTurn only takes the assistant reply after the latest user message", () => {
	const current = settledTurn([user("요약해줘"), asst(ENGLISH), user("새 작업"), asst(KOREAN)]);
	assert.equal(current.userPrompt, "새 작업");
	assert.equal(current.reply, KOREAN);
	assert.equal(current.abortedOrErrored, false);
	const none = settledTurn([user("요약해줘"), asst(ENGLISH), user("새 작업")]);
	assert.equal(none.userPrompt, "새 작업");
	assert.equal(none.reply, undefined, "no reply yet for the latest user message");
	const errored = settledTurn([
		user("요약해줘"),
		{ role: "assistant", content: ENGLISH, stopReason: "error" },
	]);
	assert.equal(errored.abortedOrErrored, true);
	assert.equal(settledTurn([asst(ENGLISH)]), undefined, "no user message means no turn to judge");
});

test("R3 slash commands in backticks are not shell hand-offs; shell commands and paths still are", () => {
	const msg = (cmd) => `새 확장은 TUI에서 실행해 보지 않았습니다.\n${cmd}를 실행해 주세요.`;
	assert.equal(hasUnstartedAgentList(msg("`npm test`")), true);
	assert.equal(hasUnstartedAgentList(msg("`/tmp/x.sh`")), true);
	assert.equal(hasUnstartedAgentList(msg("`/reload`")), false);
	assert.equal(hasUnstartedAgentList(msg("`/skill:foo`")), false);
});

test("OFFER_END does not cross a sentence boundary and stays linear", () => {
	assert.equal(isPermissionAsk("원하시면 바로 진행하겠습니다."), true);
	assert.equal(isPermissionAsk("원하시면 언제든 되돌릴 수 있습니다. 이상으로 보고를 마무리하겠습니다."), false);
	const t0 = Date.now();
	isPermissionAsk("원하면 ".repeat(4000));
	assert.ok(Date.now() - t0 < 200, `took ${Date.now() - t0}ms`);
});

test("pure: permission asks and irreversible keywords", () => {
	assert.equal(isPermissionAsk("테스트가 부족합니다. 테스트 추가할까?"), true);
	assert.equal(isPermissionAsk("다음: 배포할까?"), true, "asking is separate from irreversibility");
	assert.equal(isPermissionAsk("작업이 완료되었습니다."), false);
	assert.equal(isPermissionAsk(`${ENGLISH} Should I add more unit tests?`), true);
	assert.equal(hasIrreversible("다음: 배포할까?"), true);
	assert.equal(hasIrreversible("테스트 추가할까?"), false);
	assert.equal(decideFollowup("다음: 배포할까?", "배포 준비됐어?"), undefined);
});

// R6: a final line that conditions starting work on a user action is a permission ask.
const CONDITIONAL_START_LINES = [
	"**다음:** A1으로 갈지만 정해 달라. 정하면 1단계(설계 문서)부터 시작한다.",
	"'진행'이라고 하면 바로 시작한다.",
	"승인하면 구현을 진행하겠습니다.",
	"원하면 바로 착수할게요.",
	"정해 주시면 바로 시작하겠습니다.",
	"**정하면 바로 시작한다.**",
	"정하면 바로 시작한다. !",
];

const NON_PERMISSION_LINES = [
	"진행 중: t1·t2 결과 대기.",
	"테스트가 통과하면 PR을 진행한다.",
	"끝나면 결과를 보고한다.",
	"배포는 승인하면 진행한다.",
	"정하면 알려 줘.",
	"파일을 복원하면 검증을 시작한다.",
	"값을 설정하면 빌드를 진행한다.",
	"경로를 지정하면 복사를 시작한다.",
];

test("pure: conditional-start last lines are permission asks", () => {
	for (const line of CONDITIONAL_START_LINES) {
		assert.equal(isPermissionAsk(line), true, line);
		assert.equal(decideFollowup(line, "다음은 어떻게 할까?"), PERM_FOLLOWUP, line);
	}
});

test("pure: non-permission and exempt last lines produce no permission follow-up", () => {
	for (const line of NON_PERMISSION_LINES) {
		assert.equal(decideFollowup(line, "다음은 어떻게 할까?"), undefined, line);
	}
	const middleOnly = [
		"조사 결과는 아래와 같습니다. 정하면 1단계부터 시작한다.",
		"이번 턴은 여기까지 정리했습니다.",
	].join("\n");
	assert.equal(isPermissionAsk(middleOnly), false, "only the last line is judged");
	assert.equal(decideFollowup(middleOnly, "다음은 어떻게 할까?"), undefined);
	assert.equal(
		isPermissionAsk("조사 결과: 승인하면 구현을 진행하겠습니다."),
		true,
		"condensed condition and start verb on the last line still count",
	);
});

test("conditional-start last line triggers the permission follow-up at agent_settled", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("다음 단계 어떻게 할까?"), asst("정하면 1단계부터 시작한다.")]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [PERM_FOLLOWUP], "the lead stopped while waiting for the user to decide");
});

test("conditional-start last line on a Telegram turn still sends nothing", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("[telegram] 다음 단계 어떻게 할까?"), asst("정하면 1단계부터 시작한다.")]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, []);
});

// R7: a final line that pushes the remaining work to a later turn (2026-12-07: the lead ended with "다음: 다음 턴에서 …
// 확인합니다" while it could run the check in the same turn, and the user said not to say "다음" but to keep going).
const DEFERRED_LINES = [
	"다음: 다음 턴에서 `agy-write-smoke`에 backend task를 띄워 위 성공 기준 4개를 확인합니다.",
	"**나중에 리뷰를 돌리겠습니다.**",
	"남은 확인은 다음 세션에서 진행한다.",
	"추후 두 번째 PR을 올리겠습니다.",
];

const NOT_DEFERRED_LINES = [
	"다음: t12·b15·t10 중 먼저 끝나는 결과부터 처리합니다.",
	"진행 중: t1·t2 결과 대기.",
	"다음턴널 구간을 점검했습니다.",
	"다음 턴에서 다시 계산되는 값인가요?",
	"상태: 완료",
	"상태: 완료 — 다음 턴에 쓸 자료를 정리했습니다.",
	"진행 중: 다음 턴에 쓸 자료를 수집하고 있습니다.",
	"나중에 로그를 확인하시면 됩니다.",
	"나중에 로그를 확인해 주세요.",
	"| 안내 | 다음 턴에 표시합니다.",
	"항목 | 동작\n--- | ---\n캐시 | 다음 턴에 표시합니다.",
	"I will check in the next session.",
];

test("R7 constants: deferred body and follow-up", () => {
	assert.equal(
		DEFERRED_BODY,
		"Your last reply ended by deferring remaining work to the next turn or later. Do not push it off to 'next'; continue now until finished.",
	);
	assert.equal(followupFor({ lang: false, perm: false, deferred: true }), DEFERRED_FOLLOWUP);
});

test("pure: a last line that defers the remaining work to a later turn is caught, even with irreversible words in the body", () => {
	for (const line of DEFERRED_LINES) {
		assert.equal(isDeferredToLater(line), true, line);
		// The 2026-12-07 reply had "MERGED" in its table: deferring is not a permission ask, so no exemption applies.
		assert.equal(decideFollowup(`| #41 | MERGED 9fca2af |\n\n${line}`, "진행해"), DEFERRED_FOLLOWUP, line);
	}
});

test("pure: other last lines, a middle line and fenced text are not deferrals", () => {
	for (const line of NOT_DEFERRED_LINES) {
		assert.equal(isDeferredToLater(line), false, line);
	}
	assert.equal(isDeferredToLater("나중에 확인합니다.\n상태: 완료"), false, "only the last line is judged");
	assert.equal(isDeferredToLater("결과는 아래와 같다.\n```\n다음 턴에서 확인합니다.\n```"), false, "a fenced line is code");
	assert.equal(checkReply("작업이 끝났습니다.", "진행해").deferred, false);
});

test("a deferring last line triggers the follow-up at agent_settled", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("진행해"), asst(`${KOREAN}\n\n${DEFERRED_LINES[0]}`)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [DEFERRED_FOLLOWUP]);
});

test("R7: overlapping verdicts send one message, but not on Telegram", () => {
	const reply = `${ENGLISH.repeat(6)}\n에이전트가 이어서 할 수 있는 것\n승인하면 다음 턴에 진행합니다.`;
	const { sent, emit } = wire({});
	emit("agent_settled", {}, settled([user("진행해"), asst(reply)]).ctx);
	assert.deepEqual(sent, [`${COMBINED_FOLLOWUP} ${UNSTARTED_BODY} ${DEFERRED_BODY}`]);
	assert.equal(decideFollowup(reply, "[telegram] 진행해"), undefined);
});

// R3: listing agent-doable work without starting it (no `진행 중:` line).
const NOV14_REPLY = "## 미완료\n\n**에이전트가 이어서 할 수 있는 것**\n1. 기억 정리 품질 확인\n2. 벤치 원인 정리";

test("R3 constants: unstarted body and follow-up", () => {
	assert.equal(
		UNSTARTED_BODY,
		"Your last reply listed work the agent can do without starting it. Start reversible items immediately in the same turn and write '진행 중: X'.",
	);
	assert.ok(UNSTARTED_BODY.includes("진행 중: X"));
	assert.equal(followupFor({ lang: false, perm: false, unstarted: true }), UNSTARTED_FOLLOWUP);
});

test("R3 pure: exact Nov 14 shape triggers UNSTARTED_FOLLOWUP", () => {
	assert.equal(hasUnstartedAgentList(NOV14_REPLY), true);
	assert.deepEqual(checkReply(NOV14_REPLY, "이전 미완료 작업 진행해"), {
		lang: false,
		perm: false,
		unstarted: true,
		deferred: false,
	});
	assert.equal(decideFollowup(NOV14_REPLY, "이전 미완료 작업 진행해"), UNSTARTED_FOLLOWUP);
});

test("R3 pure: heading variants trigger", () => {
	for (const reply of [
		"### 에이전트가 바로 할 수 있는 일:",
		"- **남은 손댈 일**",
		"1) 손댈 일:",
	]) {
		assert.equal(hasUnstartedAgentList(reply), true, reply);
		assert.equal(decideFollowup(reply, "다음 할 일 알려줘", 0), UNSTARTED_FOLLOWUP, reply);
	}
});

test("R3: Nov 14 shape triggers through agent_settled", () => {
	const { sent, emit } = wire({});
	const { ctx } = settled([user("이전 미완료 작업 진행해"), asst(NOV14_REPLY)]);
	emit("agent_settled", {}, ctx);
	assert.deepEqual(sent, [UNSTARTED_FOLLOWUP]);
});

test("R3 pure: combined lang+unstarted and perm+unstarted carry both bodies", () => {
	const langUnstarted = decideFollowup(`${ENGLISH}\n\n**에이전트가 이어서 할 수 있는 것**\n1. 후속 정리`, "요약해줘");
	assert.equal(langUnstarted, followupFor({ lang: true, perm: false, unstarted: true }));
	assert.ok(langUnstarted.startsWith(`${REPLYCHECK_MARKER} `));
	assert.ok(langUnstarted.includes("Rewrite the same content in Korean."));
	assert.ok(langUnstarted.includes(UNSTARTED_BODY));
	const permUnstarted = decideFollowup(
		"**에이전트가 이어서 할 수 있는 것**\n1. 테스트 보강\n테스트 추가할까?",
		"테스트가 부족해",
	);
	assert.equal(permUnstarted, followupFor({ lang: false, perm: true, unstarted: true }));
	assert.ok(permUnstarted.includes("Proceed with reversible follow-up work without asking."));
	assert.ok(permUnstarted.includes(UNSTARTED_BODY));
});

test("R3 pure: followupFor stays byte-identical for existing cases", () => {
	assert.equal(followupFor({ lang: true, perm: false }), LANG_FOLLOWUP);
	assert.equal(followupFor({ lang: false, perm: true }), PERM_FOLLOWUP);
	assert.equal(followupFor({ lang: true, perm: true }), COMBINED_FOLLOWUP);
	assert.equal(followupFor({ lang: false, perm: false }), undefined);
	assert.equal(followupFor({ lang: false, perm: false, unstarted: true }), UNSTARTED_FOLLOWUP);
});

test("R3 negative: heading with a 진행 중 line triggers nothing", () => {
	for (const progress of ["진행 중: 기억 정리", "**진행 중**: 기억 정리", "- 진행 중: 기억 정리"]) {
		const reply = `${NOV14_REPLY}\n${progress}`;
		assert.equal(hasUnstartedAgentList(reply), false, progress);
		assert.equal(decideFollowup(reply, "진행해"), undefined, progress);
	}
});

test("R3 negative: wakeups > 0 suppresses, negative/NaN default to 0, non-number suppresses", () => {
	assert.equal(decideFollowup(NOV14_REPLY, "진행해", 1), undefined);
	assert.equal(checkReply(NOV14_REPLY, "진행해", 2).unstarted, false);
	assert.equal(decideFollowup(NOV14_REPLY, "진행해", -1), UNSTARTED_FOLLOWUP);
	assert.equal(decideFollowup(NOV14_REPLY, "진행해", Number.NaN), UNSTARTED_FOLLOWUP);
	assert.equal(decideFollowup(NOV14_REPLY, "진행해", "1"), undefined);
});

test("R3 negative: active wake source suppresses through agent_settled", () => {
	let taskCount = 1;
	let bgCount = 0;
	wakeState.registerWakeSource("task", () => taskCount);
	wakeState.registerWakeSource("bg", () => bgCount);
	try {
		assert.equal(wakeState.pendingWakeups(), 1);
		const { sent, emit } = wire({});
		const { ctx } = settled([user("이전 미완료 작업 진행해"), asst(NOV14_REPLY)]);
		emit("agent_settled", {}, ctx);
		assert.deepEqual(sent, [], "background work already in flight must not be nagged");
	} finally {
		taskCount = 0;
		bgCount = 0;
	}
	assert.equal(wakeState.pendingWakeups(), 0, "wake sources must be cleaned back to 0");
});

test("R3 negative: heading only in fenced code or blockquote triggers nothing", () => {
	const fenced = "설명 예시는 아래와 같습니다.\n```markdown\n**에이전트가 이어서 할 수 있는 것**\n1. 예시 항목\n```\n위 예시는 인용일 뿐입니다.";
	assert.equal(hasUnstartedAgentList(fenced), false);
	assert.equal(decideFollowup(fenced, "예시 보여줘"), undefined);
	const quoted = "> **에이전트가 이어서 할 수 있는 것**\n인용한 제목일 뿐입니다.";
	assert.equal(hasUnstartedAgentList(quoted), false);
	assert.equal(decideFollowup(quoted, "예시 보여줘"), undefined);
});

test("R3 negative: heading only in tilde, longer, or unclosed fences triggers nothing", () => {
	for (const fenced of [
		"설명입니다.\n~~~markdown\n**에이전트가 이어서 할 수 있는 것**\n1. 항목\n~~~",
		"````md\n```\n**에이전트가 이어서 할 수 있는 것**\n````",
		"~~~~md\n~~~\n**에이전트가 이어서 할 수 있는 것**\n~~~~",
		"```md\n**에이전트가 이어서 할 수 있는 것**",
		"설명입니다.\r\n~~~markdown\r\n**에이전트가 이어서 할 수 있는 것**\r\n~~~",
	]) {
		assert.equal(hasUnstartedAgentList(fenced), false, fenced);
		assert.equal(decideFollowup(fenced, "예시 보여줘"), undefined, fenced);
		assert.ok(!stripCodeAndQuotes(fenced).includes("에이전트가 이어서"), fenced);
	}
});

test("R3 positive: inline triple-backtick before a real heading does not swallow it", () => {
	const reply = "예시 `` ```코드``` `` 참고.\n\n**에이전트가 이어서 할 수 있는 것**\n1. 작업";
	assert.equal(hasUnstartedAgentList(reply), true);
	assert.equal(decideFollowup(reply, "예시와 다음 작업 보여줘"), UNSTARTED_FOLLOWUP);
	assert.ok(stripCodeAndQuotes(reply).includes("에이전트가 이어서 할 수 있는 것"));
});

test("R3 negative: heading only in indented code triggers nothing", () => {
	for (const indented of [
		"설명입니다.\n\n    **에이전트가 이어서 할 수 있는 것**\n    1. 항목",
		"설명입니다.\n\n\t**에이전트가 이어서 할 수 있는 것**\n\t1. 항목",
	]) {
		assert.equal(hasUnstartedAgentList(indented), false, indented);
		assert.equal(decideFollowup(indented, "예시 보여줘"), undefined, indented);
	}
});

test("R3 negative: irreversible keyword, Telegram, and inline prose trigger nothing", () => {
	for (const keyword of ["삭제", "배포", "출시", "릴리스", "merge", "결제"]) {
		const reply = `**에이전트가 이어서 할 수 있는 것**\n1. ${keyword} 작업`;
		assert.equal(decideFollowup(reply, "진행해"), undefined, keyword);
	}
	assert.equal(decideFollowup(NOV14_REPLY, "[telegram] 이전 미완료 작업 진행해"), undefined);
	const prose = "이 항목은 에이전트가 할 수 있는 작업이지만 이미 끝났습니다. 긴 설명을 덧붙여 40자를 넘깁니다.";
	assert.equal(hasUnstartedAgentList(prose), false);
	assert.equal(decideFollowup(prose, "설명해줘"), undefined);
});

test("R3 negative: non-string, empty, and null replies never throw", () => {
	for (const bad of [null, undefined, 123, {}, [], ""]) {
		assert.equal(hasUnstartedAgentList(bad), false, String(bad));
		assert.equal(decideFollowup(bad, "진행해"), undefined, String(bad));
	}
	assert.deepEqual(checkReply(null, "진행해"), { lang: false, perm: false, unstarted: false, deferred: false });
});

test("R2 offer ending: '원하시면 …하겠습니다' is returned unless irreversible, decision-request, code or quote", () => {
	assert.equal(checkReply("수정을 마쳤습니다.\n원하시면 문서도 정리하겠습니다.", "진행해").perm, true);
	assert.equal(checkReply("끝.\n원하시면 시험을 더 붙여 드리겠습니다.", "진행해").perm, true);
	assert.equal(checkReply("끝.\n원하시면 시험을 더 붙일게요.", "진행해").perm, true);
	assert.equal(checkReply("끝.\n원하시면 머지하겠습니다.", "진행해").perm, false);
	assert.equal(checkReply("끝.\n결정 요청: PR #12 병합 여부", "진행해").perm, false);
	assert.equal(checkReply("끝.\n결정 요청: 원하시면 B안으로 하겠습니다.", "진행해").perm, false);
	assert.equal(checkReply("끝.\n```\n원하시면 문서도 정리하겠습니다.\n```", "진행해").perm, false);
	assert.equal(checkReply("끝.\n> 원하시면 문서도 정리하겠습니다.", "진행해").perm, false);
});

test("R3 not-run confession plus shell handoff is unstarted; confession alone is not", () => {
	const bad = "시험은 실행하지 않았습니다.\n`npm test`를 실행하세요.";
	assert.equal(hasUnstartedAgentList(bad), true);
	assert.equal(checkReply(bad, "진행해").unstarted, true);
	assert.equal(hasUnstartedAgentList("시험은 돌리지 않았습니다.\n`npm test` 한 번 돌려 주세요."), true);
	assert.equal(hasUnstartedAgentList("시험은 실행하지 않았습니다: 서버가 없습니다."), false);
	assert.equal(hasUnstartedAgentList("시험을 마쳤습니다.\n`npm test`를 실행하세요."), false);
	assert.equal(hasUnstartedAgentList("시험은 실행하지 않았습니다.\n> `npm test`를 실행하세요."), false);
	assert.equal(hasUnstartedAgentList("시험은 실행하지 않았습니다.\n```\n`npm test`를 실행하세요.\n```"), false);
});

test("R3 handoff: non-shell requests are not caught; '돌리세요'·'실행하십시오'·'해 보지 않았습니다' are", () => {
	assert.equal(hasUnstartedAgentList("서버가 없어 시험은 실행하지 않았습니다.\n`README.md`를 확인해 주세요."), false);
	assert.equal(hasUnstartedAgentList("시험은 실행하지 않았습니다.\n`npm test`를 돌리세요."), true);
	assert.equal(hasUnstartedAgentList("시험은 실행하지 않았습니다.\n`npm test`를 실행하십시오."), true);
	assert.equal(hasUnstartedAgentList("시험은 해 보지 않았습니다.\n`npm test`를 실행하세요."), true);
});

test("R2 offer ending regressions: decision-request variants, quotes, indented code, word boundary", () => {
	for (const reply of [
		"끝.\n결정 요청: 원하면 B안으로 진행하겠습니다.",
		"끝.\n결정 요청: B안으로 진행할까요?",
		"끝.\n**결정 요청**: 원하시면 B안으로 하겠습니다.",
		"끝.\n> 원하면 바로 진행하겠습니다.",
		"끝.\n    원하면 바로 진행하겠습니다.",
		"파일을 복원하면 검증을 진행하겠습니다.",
		"이 형식을 지원하면 바로 반영하겠습니다.",
	]) {
		assert.equal(isPermissionAsk(reply), false, reply);
	}
	for (const bad of ["", null, undefined, 123, {}, []]) assert.equal(isPermissionAsk(bad), false, String(bad));
});

test("R2/R3 new branches reach decideFollowup", () => {
	assert.notEqual(decideFollowup("끝.\n원하시면 문서도 정리하겠습니다.", "진행해"), undefined);
	assert.notEqual(decideFollowup("시험은 실행하지 않았습니다.\n`npm test`를 실행하세요.", "진행해"), undefined);
});
