// #132: drive the registered hooks without starting Pi, calling a model, or touching a real home.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { tmpDir, tmpHome } from "./tmp.mjs";
import {
	getUiLanguage, readUiLanguage, readUiSettings, saveUiLanguage, startUiSession, uiAgentDir, UI_SETTINGS_FILE,
} from "../extensions/shared/ui-language.ts";
import { ORCA_WORKER_KEY } from "../extensions/shared/orca-worker.ts";
import language, { LANGUAGE_SECTION, languageMessages } from "../extensions/xiegent-ux/language/index.ts";
import handoff from "../extensions/xiegent-ux/handoff/index.ts";
import { handoffMessages, HANDOFF_LEAD, formatThresholdWarn } from "../extensions/xiegent-ux/handoff/handoff.ts";
import replycheck from "../extensions/xiegent-review/replycheck/index.ts";
import { LONG_TURN_NOTICE } from "../extensions/xiegent-review/replycheck/long-turn.ts";
import { decideFollowup, KOREAN_NOTICE, PERM_FOLLOWUP } from "../extensions/xiegent-review/replycheck/replycheck.ts";

let home, dir, file;
const english = "All pending tasks were reviewed and the implementation passed every available test.";
const korean = "변경된 파일을 모두 검토하고 해당 기능의 동작을 확인했습니다. 모든 검증을 통과했습니다.";
const data = (language, extra = {}) => JSON.stringify({ version: 1, language, ...extra });

beforeEach(() => {
	home = tmpHome("xg-language-");
	dir = path.join(home, "custom agent");
	file = path.join(dir, UI_SETTINGS_FILE);
	fs.mkdirSync(dir);
	process.env.PI_CODING_AGENT_DIR = dir;
	for (const key of ["PI_TASK_DEPTH", "XIEGENT_LANGUAGE", "XIEGENT_REPLYCHECK", "XIEGENT_HANDOFF", "XIEGENT_ORCA_WORKER"]) delete process.env[key];
	delete globalThis[ORCA_WORKER_KEY];
});

function wire(withSessionId = true, earlierSessionStart) {
	const commands = {}, commandRegistrations = [], events = {}, sent = [], notices = [], branch = [];
	let id;
	const pi = {
		on(name, handler) { (events[name] ??= []).push(handler); },
		registerCommand(name, command) {
			// The Pi SDK copies options and replaces the previous entry for the same name.
			commands[name] = { ...command };
			commandRegistrations.push(commands[name].description);
		},
		sendUserMessage(text) { sent.push(text); },
	};
	const ctx = {
		hasUI: true,
		sessionManager: { getSessionId: withSessionId ? () => id : undefined, getBranch: () => branch },
		ui: { notify: (text, level) => notices.push({ text, level }) },
	};
	if (earlierSessionStart) pi.on("session_start", earlierSessionStart);
	language(pi);
	replycheck(pi);
	handoff(pi);
	const emit = (name, event = {}) => {
		let result;
		for (const fn of events[name] ?? []) result = fn(event, ctx) ?? result;
		return result;
	};
	return {
		commands, commandRegistrations, sent, notices, emit, branch,
		start(reason = "startup", sessionId = "one") {
			id = sessionId;
			emit("session_start", { reason });
		},
		change: (value) => commands["xiegent-language"].handler(value, ctx),
		lead(prompt, sections = {}) {
			assert.equal(emit("before_agent_start", { prompt, systemPromptOptions: { sections } }), undefined);
			return sections[LANGUAGE_SECTION];
		},
	};
}

test("R2: custom agent directories beat HOME; no project, locale or install-only environment override", () => {
	process.env.XIEGENT_LANGUAGE = "en";
	assert.equal(uiAgentDir(), dir);
	assert.equal(readUiLanguage(), "ko");
	const first = readUiSettings();
	assert.equal(first.fingerprint, "missing");
	assert.equal(fs.existsSync(file), false);
	saveUiLanguage(dir, "en", first.fingerprint);
	assert.deepEqual(JSON.parse(fs.readFileSync(file)), { version: 1, language: "en" });
	if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o077, 0);
	assert.equal(readUiLanguage(), "en");
	delete process.env.PI_CODING_AGENT_DIR;
	assert.equal(uiAgentDir(), path.join(home, ".pi", "agent"));
	assert.equal(readUiLanguage(), "ko");
});

test("R2: an explicit POSIX agent directory is not trimmed", { skip: process.platform === "win32" }, async () => {
	const literal = dir + " ";
	process.env.PI_CODING_AGENT_DIR = literal;
	assert.equal(uiAgentDir(), literal);
	const run = wire();
	run.start();
	await run.change("en");
	assert.equal(readUiLanguage(literal), "en");
	assert.equal(fs.existsSync(file), false, "the similarly named directory is untouched");
});

test("R2: preserve other keys, block concurrent replacement at preflight and just before publish", (t) => {
	const extra = { theme: "기본", editor: { mode: 1 }, flags: [false, 0] };
	fs.writeFileSync(file, data("ko", extra));
	const stale = readUiSettings();
	assert.deepEqual(Object.keys(stale).sort(), ["fingerprint", "language"]);
	saveUiLanguage(dir, "en", stale.fingerprint);
	assert.deepEqual(JSON.parse(fs.readFileSync(file)), { ...extra, version: 1, language: "en" });
	assert.throws(() => saveUiLanguage(dir, "ko", stale.fingerprint));
	const next = readUiSettings();
	fs.writeFileSync(file + ".pending", "another writer");
	assert.throws(() => saveUiLanguage(dir, "ko", next.fingerprint));
	assert.equal(fs.readFileSync(file + ".pending", "utf8"), "another writer");
	fs.unlinkSync(file + ".pending");
	const intervening = data("en", { other: "writer" });
	const sync = fs.fsyncSync;
	t.mock.method(fs, "fsyncSync", (fd) => {
		sync(fd);
		fs.writeFileSync(file, intervening);
	});
	assert.throws(() => saveUiLanguage(dir, "ko", next.fingerprint));
	assert.equal(fs.readFileSync(file, "utf8"), intervening);
	assert.equal(fs.existsSync(file + ".pending"), false);
});

test("R2: a concurrently replaced staging file is neither published nor deleted", { skip: process.platform === "win32" }, (t) => {
	fs.writeFileSync(file, data("ko"));
	const sync = fs.fsyncSync;
	t.mock.method(fs, "fsyncSync", (fd) => {
		sync(fd);
		fs.unlinkSync(file + ".pending");
		fs.writeFileSync(file + ".pending", "someone else's file");
	});
	assert.throws(() => saveUiLanguage(dir, "en", readUiSettings().fingerprint));
	assert.equal(fs.readFileSync(file, "utf8"), data("ko"));
	assert.equal(fs.readFileSync(file + ".pending", "utf8"), "someone else's file");
});

test("R2: invalid preferences, oversized input, nonfiles and managed links are never replaced", () => {
	for (const broken of ["{", "null", "[]", data("fr"), data("ko", { version: 2 }), data("en", { x: "a".repeat(1_048_576) })]) {
		fs.writeFileSync(file, broken);
		assert.throws(() => readUiSettings());
		assert.throws(() => saveUiLanguage(dir, "ko", "missing"));
		assert.equal(fs.readFileSync(file, "utf8"), broken);
	}
	fs.unlinkSync(file);
	const target = path.join(home, "managed.json");
	fs.writeFileSync(target, data("en"));
	for (const make of [fs.linkSync, ...(process.platform === "win32" ? [] : [fs.symlinkSync])]) {
		make(target, file);
		assert.throws(() => readUiSettings());
		assert.throws(() => saveUiLanguage(dir, "ko", "missing"));
		assert.equal(fs.readFileSync(target, "utf8"), data("en"));
		fs.unlinkSync(file);
	}
	fs.mkdirSync(file);
	assert.throws(() => saveUiLanguage(dir, "ko", "missing"));
	assert.ok(fs.lstatSync(file).isDirectory());
});

test("R2/R3: a command pins UI and one stable lead section through every turn and /reload; new sessions switch", async () => {
	const run = wire();
	run.start();
	const sections = { unrelated: "keep this" };
	const ko = run.lead("start", sections);
	assert.match(ko, /Use Korean for user-facing replies and deliverables/);
	assert.match(ko, /explicitly requests another language for that specific output/);
	assert.match(ko, /agent-to-agent instructions and reports in English/);
	assert.doesNotMatch(ko, /[가-힣]/);
	await run.change("EN");
	assert.equal(fs.existsSync(file), false);
	await run.change("en");
	assert.equal(run.notices.at(-1).level, "info");
	assert.equal(readUiLanguage(), "en");
	assert.equal(getUiLanguage(), "ko");
	assert.equal(run.lead("write a Japanese letter", sections), ko);
	assert.deepEqual(sections, { unrelated: "keep this", [LANGUAGE_SECTION]: ko });
	const reloaded = wire();
	reloaded.start("reload");
	assert.equal(reloaded.lead("follow up"), ko);
	assert.equal(getUiLanguage(), "ko");
	reloaded.start("new", "two");
	assert.equal(getUiLanguage(), "en");
	const en = reloaded.lead("한국어 로그");
	assert.equal(en, ko.replace("Use Korean", "Use English"));
	await reloaded.change("ko");
	assert.equal(reloaded.lead("another turn"), en);
	assert.equal(getUiLanguage(), "en");
	reloaded.start("new", "three");
	assert.equal(getUiLanguage(), "ko");
	assert.equal(reloaded.lead("follow up"), ko);
	assert.deepEqual([...run.sent, ...reloaded.sent, ...run.branch, ...reloaded.branch], []);
});

test("R5: autocomplete uses the newly active language after Pi snapshots command options on each factory load", async () => {
	const { ko, en } = languageMessages;
	const first = wire();
	first.start();
	assert.deepEqual(first.commandRegistrations, [ko.description]);
	await first.change("en");
	const reload = wire();
	reload.start("reload");
	assert.deepEqual(reload.commandRegistrations, [ko.description]);
	const next = wire();
	assert.equal(next.commands["xiegent-language"].description, ko.description, "new factory runs before session_start");
	next.start("new", "two");
	assert.equal(next.commands["xiegent-language"].description, en.description);
	next.start("reload", "two");
	assert.deepEqual(next.commandRegistrations, [ko.description, en.description]);
	assert.deepEqual(Object.keys(next.commands), ["xiegent-language"]);
	await next.change("");
	assert.equal(next.notices.at(-1).text, en.usage.replace("{language}", "en"));
});

test("R2: an early read cannot pin a preference; /reload without a session ID still cannot switch mid-session", async () => {
	const run = wire(false);
	assert.equal(getUiLanguage(), "ko");
	fs.writeFileSync(file, data("en"));
	run.start();
	assert.equal(getUiLanguage(), "en");
	await run.change("ko");
	const reloaded = wire(false);
	reloaded.start("reload");
	assert.equal(getUiLanguage(dir + path.sep), "en");
	assert.match(reloaded.lead("continue"), /Use English/);
	reloaded.start("new");
	assert.equal(getUiLanguage(), "ko");
});

test("R2/R5: an earlier command factory selects the shared locale without duplicating or absorbing the warning", () => {
	fs.writeFileSync(file, data("en"));
	const earlier = [];
	const run = wire(false, (event) => {
		const start = startUiSession(uiAgentDir(), undefined, event.reason === "reload", event);
		earlier.push(start.session.language);
		// Stand-in for a concurrent editor. This start is already pinned.
		if (event.reason === "startup") fs.writeFileSync(file, data("ko"));
	});
	run.start();
	assert.equal(run.commands["xiegent-language"].description, languageMessages.en.description);
	assert.match(run.lead("show status"), /Use English/);
	fs.writeFileSync(file, "{malformed");
	run.start("new", "two");
	run.start("reload", "two");
	assert.deepEqual(earlier, ["en", "en", "en"]);
	assert.deepEqual(run.notices, [{ text: languageMessages.en.invalid.replace("{language}", "en"), level: "warning" }]);
});

test("R2: corrupt state uses the last valid session once, never leaks or clobbers changes", async () => {
	fs.writeFileSync(file, data("en"));
	const run = wire();
	run.start();
	fs.writeFileSync(file, data("ko", { secret: "new-user-secret" }));
	await run.change("en");
	assert.equal(run.notices.pop().level, "error");
	assert.equal(fs.readFileSync(file, "utf8"), data("ko", { secret: "new-user-secret" }));
	fs.writeFileSync(file, "{private-malformed");
	run.start("new", "two");
	run.start("reload", "two");
	assert.equal(getUiLanguage(), "en");
	assert.equal(run.notices.length, 1);
	assert.match(run.notices[0].text, /Cannot read xiegent-ui.json/);
	await run.change("ko");
	assert.equal(run.notices.at(-1).level, "error");
	assert.equal(fs.readFileSync(file, "utf8"), "{private-malformed");
	assert.doesNotMatch(JSON.stringify(run.notices), /new-user-secret|private-malformed/);
	process.env.PI_CODING_AGENT_DIR = home;
	fs.writeFileSync(path.join(home, UI_SETTINGS_FILE), "{");
	run.start("new", "three");
	assert.equal(getUiLanguage(), "ko", "no previous preference leaks across agent directories");
	assert.equal(run.notices.at(-1).level, "warning");
});

test("R3: legacy personal prompts are diagnosed privately, never edited or echoed", () => {
	fs.writeFileSync(file, data("en"));
	const claude = path.join(home, "CLAUDE.md"), append = path.join(dir, "APPEND_SYSTEM.md");
	const legacy = "Always answer the user in Korean. private-text";
	fs.writeFileSync(claude, legacy);
	const run = wire();
	run.start();
	run.start("reload");
	assert.deepEqual(run.notices, [{ level: "warning", text: languageMessages.en.conflict }]);
	assert.doesNotMatch(run.lead("hello"), /private-text/);
	assert.equal(fs.readFileSync(claude, "utf8"), legacy);
	fs.writeFileSync(claude, fs.readFileSync(new URL("../config/CLAUDE.md", import.meta.url)));
	fs.writeFileSync(append, "Write all user-facing text in Korean, including tool notices.");
	run.start("new", "two");
	assert.equal(run.notices.length, 2);
	assert.equal(fs.readFileSync(append, "utf8"), "Write all user-facing text in Korean, including tool notices.");
	fs.writeFileSync(append, fs.readFileSync(new URL("../config/APPEND_SYSTEM.md", import.meta.url)));
	run.start("new", "three");
	assert.equal(run.notices.length, 2, "the neutral defaults do not conflict");
	assert.deepEqual(run.sent, []);
});

test("R3: a linked personal prompt is judged by what it says, not by being a link", { skip: process.platform === "win32" }, () => {
	fs.writeFileSync(file, data("en"));
	const store = tmpDir("xg-linked-prompt-");
	const neutral = path.join(store, "neutral.md"), korean = path.join(store, "korean.md");
	fs.writeFileSync(neutral, "Keep answers short. private-text");
	fs.writeFileSync(korean, "Always answer the user in Korean. private-text");
	const claude = path.join(home, "CLAUDE.md"), append = path.join(dir, "APPEND_SYSTEM.md");
	fs.symlinkSync(neutral, claude);
	fs.symlinkSync(neutral, append);
	const run = wire();
	run.start();
	assert.deepEqual(run.notices, [], "an overlay or dotfiles link to a neutral prompt is not a conflict");
	fs.rmSync(append);
	fs.symlinkSync(korean, append);
	run.start("new", "two");
	assert.deepEqual(run.notices, [{ level: "warning", text: languageMessages.en.conflict }]);
	fs.rmSync(append);
	fs.symlinkSync(path.join(store, "missing.md"), append);
	run.start("new", "three");
	assert.equal(run.notices.length, 2, "a link that cannot be read is still reported");
	fs.rmSync(append);
	fs.symlinkSync(store, append);
	run.start("new", "four");
	assert.equal(run.notices.length, 3, "a link to something other than a regular file is still reported");
	assert.doesNotMatch(JSON.stringify(run.notices), /private-text/);
	assert.equal(fs.readFileSync(korean, "utf8"), "Always answer the user in Korean. private-text");
});

test("R3: a prompt link stops after one hop and is subject to the 128 KiB limit", (t) => {
	fs.writeFileSync(file, data("en"));
	const append = path.join(dir, "APPEND_SYSTEM.md");
	const intermediate = path.join(dir, "second.md");
	const target = path.join(dir, "personal.md");
	fs.writeFileSync(target, "private-text");
	// Model a relative link, including on Windows hosts without symlink privileges.
	const links = new Map([[append, "second.md"], [intermediate, "personal.md"]]);
	const { lstatSync, readlinkSync, realpathSync, openSync } = fs;
	t.mock.method(fs, "lstatSync", (name, opts) => links.has(name) ? { isSymbolicLink: () => true, isFile: () => false } : lstatSync(name, opts));
	t.mock.method(fs, "readlinkSync", (name, opts) => links.get(name) ?? readlinkSync(name, opts));
	t.mock.method(fs, "realpathSync", (name, opts) => links.has(name) ? target : realpathSync(name, opts));
	const opened = [];
	t.mock.method(fs, "openSync", (name, flags, mode) => {
		if (name === target) opened.push(flags);
		return openSync(name, flags, mode);
	});
	const run = wire();
	run.start();
	assert.deepEqual(opened, [], "a second link must not be followed");
	const warning = { level: "warning", text: languageMessages.en.conflict };
	assert.deepEqual(run.notices, [warning]);
	links.set(append, "personal.md");
	for (const delta of [-1, 0, 1]) {
		fs.writeFileSync(target, "x".repeat(128 * 1024 + delta));
		opened.length = 0;
		run.start("new", "size" + delta);
		assert.equal(opened.length, delta <= 0 ? 1 : 0);
		if (delta <= 0 && fs.constants.O_NOFOLLOW) assert.ok(opened[0] & fs.constants.O_NOFOLLOW);
	}
	assert.deepEqual(run.notices, [warning, warning]);
});

test("R3: no lead section for task children or supervised Orca workers, even with a stale section", () => {
	process.env.PI_TASK_DEPTH = "1";
	const child = wire();
	assert.equal(child.commands["xiegent-language"], undefined);
	assert.equal(child.lead("do this"), undefined);
	delete process.env.PI_TASK_DEPTH;
	const worker = wire();
	worker.start();
	assert.equal(worker.lead("[xiegent-orca-worker]", { [LANGUAGE_SECTION]: "stale" }), undefined);
	assert.equal(worker.lead("next turn"), undefined);
});

test("R3: English tool results, Korean logs and handoff cannot trigger Korean correction in English sessions", () => {
	fs.writeFileSync(file, data("en"));
	const run = wire();
	run.start();
	run.emit("agent_start");
	run.branch.push({ role: "user", content: "check these logs" }, { role: "assistant", content: english });
	const tool = { content: [{ type: "text", text: korean.repeat(100) }], structuredContent: { raw: "원문" } };
	run.emit("message_end", { message: { role: "assistant", content: english, durationMs: 120001 } });
	const result = run.emit("tool_result", tool);
	assert.equal(result.structuredContent, tool.structuredContent);
	assert.deepEqual(result.content, [{ type: "text", text: LONG_TURN_NOTICE }, ...tool.content]);
	assert.equal(run.emit("tool_result", tool), undefined);
	run.emit("message_end", { message: { role: "assistant", content: english } });
	assert.equal(run.emit("tool_result", { content: [{ type: "text", text: english.repeat(100) }] }), undefined);
	run.emit("agent_settled");
	assert.deepEqual(run.sent, []);
	assert.doesNotMatch(HANDOFF_LEAD, /Korean|[가-힣]/);
	assert.match(run.lead(HANDOFF_LEAD + korean), /Use English/);
	run.emit("session_before_compact", {});
	assert.deepEqual(run.notices, [{ text: handoffMessages.en.compact, level: "warning" }]);
	run.branch.push({ role: "user", content: "check the tests" }, { role: "assistant", content: "Should I add more tests?" });
	run.emit("agent_settled");
	assert.deepEqual(run.sent, [PERM_FOLLOWUP]);
	for (const label of ["Decision request:", "결정 요청:"]) {
		assert.equal(decideFollowup(label + " Should I choose A or B?", "check", 0, "en"), undefined);
	}
	assert.match(decideFollowup("남은 손댈 일:\n- tests", "check", 0, "en"), /In progress: X/);
	assert.equal(decideFollowup("남은 손댈 일:\nIn progress: tests", "check", 0, "en"), undefined);
	for (const action of ["deploy", "delete", "merge", "publish", "purchase"]) {
		assert.equal(decideFollowup("Should I " + action + " this?", "check", 0, "en"), undefined);
	}
});

test("R3: Korean sessions keep notice limits and explicit other-language exceptions", () => {
	const run = wire();
	run.start();
	run.emit("agent_start");
	run.branch.push({ role: "user", content: "요약해줘" });
	const result = { content: [{ type: "text", text: english }], structuredContent: 0 };
	const first = run.emit("tool_result", result);
	assert.equal(first.structuredContent, 0);
	assert.equal(first.content.at(-1).text, KOREAN_NOTICE);
	assert.equal(run.emit("tool_result", result), undefined);
	run.emit("agent_start");
	run.branch.push({ role: "user", content: "영어로 답변해줘" });
	assert.equal(run.emit("tool_result", result), undefined);
	run.branch.push({ role: "assistant", content: english });
	run.emit("agent_settled");
	assert.deepEqual(run.sent, []);
});

test("R5: language and handoff catalogues have identical keys and named fields in both languages", () => {
	const fields = (text) => text.match(/\{[a-zA-Z]+\}/g)?.sort() ?? [];
	for (const { ko, en } of [languageMessages, handoffMessages]) {
		assert.deepEqual(Object.keys(ko).sort(), Object.keys(en).sort());
		for (const id of Object.keys(en)) {
			assert.deepEqual(fields(ko[id]), fields(en[id]), id);
			assert.doesNotMatch(en[id], /[가-힣]/);
		}
	}
	assert.match(formatThresholdWarn(900, 1000, "en"), /threshold \(1000\) is 900/);
});
