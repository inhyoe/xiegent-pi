import assert from "node:assert/strict";
import { test } from "node:test";
import { claimFollowup, FOLLOWUP_CLAIM_KEY } from "../extensions/shared/followup-claim.ts";
import * as lead from "../extensions/xiegent-review/lead-429/lead-429.ts";
import { createLead429 } from "../extensions/xiegent-review/lead-429/index.ts";
import { createAutoReload, getAutoReloadState, requestAutoReload } from "../extensions/xiegent-ux/auto-reload/index.ts";
import { tmpDir } from "./tmp.mjs";

const NOW = 1796750156700;
const F = { role: "assistant", stopReason: "error", provider: "anthropic-2", model: "claude-opus-5-5",
	errorMessage: '429 {"type":"error","error":{"type":"rate_limit_error","message":"…"},"request_id":"req_test"}',
	retryAfterMs: 243000, timestamp: 1796750156325 };
const user = content => ({ role: "user", content });
const parse = changes => lead.stopFromBranch([user("A 해줘"), { type: "message", message: { ...F, ...changes } }, { type: "custom" }]);

test("only a final assistant 429 error identifies a stop; role-less entries are skipped", () => {
	const expected = { provider: "anthropic-2", modelId: "claude-opus-5-5", timestamp: 1796750156325, retryAfterMs: 243000 };
	assert.deepEqual(parse(), expected);
	assert.deepEqual(parse({ errorMessage: " 429" }), expected);
	for (const errorMessage of ["500 {...}", "529 overloaded", "4290 x", "1429 x", "HTTP 429 x", "", 429, "\u0000429 x"]) {
		assert.equal(parse({ errorMessage }), undefined);
	}
	for (const changes of [{ stopReason: "aborted" }, { stopReason: "stop" }, { role: "toolResult" }, { model: "" }, { provider: "" }]) {
		assert.equal(parse(changes), undefined);
	}
	for (const branch of [null, {}, [], [F, { role: "assistant", stopReason: "stop" }], [F, user("다음")]]) {
		assert.equal(lead.stopFromBranch(branch), undefined);
	}
});

test("reset time needs a positive finite delay and falls back to now without a timestamp", () => {
	assert.equal(lead.resetAtOf(parse(), NOW), 1796750399325);
	for (const retryAfterMs of [undefined, NaN, 0, -1, "243000", Infinity]) {
		const stop = parse({ retryAfterMs });
		assert.equal(Object.hasOwn(stop, "retryAfterMs"), false);
		assert.equal(lead.resetAtOf(stop, NOW), undefined);
	}
	for (const timestamp of [undefined, NaN, Infinity, "0"]) {
		const stop = parse({ timestamp });
		assert.equal(Object.hasOwn(stop, "timestamp"), false);
		assert.equal(lead.resetAtOf(stop, NOW), 1796750399700);
	}
	assert.equal(lead.resetAtOf(parse({ timestamp: 0 }), NOW), 243000);
});

test("resume requires a readable non-Telegram anchor", () => {
	const resume = { role: "custom", content: lead.RESUME_MESSAGE };
	for (const messages of [[], [F], [resume], [user("A 해줘"), user(42)], [user("[telegram] A 해줘"), F, resume],
		[user("  [telegram|chat=1] A 해줘")], [user("[telegram] A 해줘"), user("[xiegent-replycheck] 점검")]]) {
		assert.equal(lead.anchorBlocksResume(messages), true);
	}
	for (const prompt of ["telegram 설정 알려줘", "[telegrams] x", "[telegram x", "A 해줘 [telegram] B", "`[telegram]` x"]) {
		assert.equal(lead.anchorBlocksResume([user(prompt), F, resume]), false);
	}
});

const decide = (changes, streak = 0, total = 0) => lead.decideResume({ now: NOW, stop: parse(changes), streak, total });

test("first wait, ten-minute boundary and expired reset use the five-second margin", () => {
	assert.deepEqual(decide(undefined, 1, 19), { kind: "wait", delayMs: 247625, resumeAt: 1796750404325 });
	assert.deepEqual(decide({ retryAfterMs: 600375 }), { kind: "wait", delayMs: 605000, resumeAt: NOW + 605000 });
	assert.deepEqual(decide({ retryAfterMs: 600376 }), { kind: "stop", reason: "too-long", resetAt: NOW + 600001 });
	assert.deepEqual(decide({ timestamp: NOW - 1000, retryAfterMs: 100 }), { kind: "wait", delayMs: 5000, resumeAt: NOW + 5000 });
});

test("reset eligibility precedes count caps and total precedes streak", () => {
	assert.deepEqual(decide({ retryAfterMs: undefined }, 2, 20), { kind: "stop", reason: "unknown-reset" });
	assert.deepEqual(decide({ retryAfterMs: 86325000 }, 2, 20), { kind: "stop", reason: "too-long", resetAt: 1796836481325 });
	assert.deepEqual(decide(undefined, 2, 20), { kind: "stop", reason: "total-cap", resetAt: 1796750399325 });
	assert.deepEqual(decide(undefined, 2, 19), { kind: "stop", reason: "streak-cap", resetAt: 1796750399325 });
});

test("each notice gives the exact UTC time or reason without provider error details", () => {
	const prefix = "[xiegent-lead-429] anthropic-2/claude-opus-5-5 한도(429)로 멈춤. ";
	const end = " 자동으로 이어 가지 않습니다. 입력이 필요합니다. 끄기: XIEGENT_LEAD_429=off";
	for (const [decision, body] of [
		[decide(), "12-08 17:20Z쯤 자동으로 이어 갑니다. 끄기: XIEGENT_LEAD_429=off"],
		[decide({ retryAfterMs: undefined }), "풀리는 시각을 알 수 없어" + end],
		[decide({ retryAfterMs: 86325000 }), "12-09 17:14Z에 풀립니다. 10분을 넘어" + end],
		[decide(undefined, 2), "12-08 17:19Z에 풀립니다. 같은 계정 연속 2회를 다 써서" + end],
		[decide(undefined, 0, 20), "12-08 17:19Z에 풀립니다. 누적 20회를 다 써서" + end],
	]) assert.equal(lead.noticeLine(decision, parse()), prefix + body);
	assert.equal(lead.RESUME_BODY, "The previous request stopped due to a provider rate limit (429). Do not repeat already completed work; continue from where it stopped.");
	assert.equal(lead.RESUME_MESSAGE, `<xiegent-lead429>${lead.RESUME_BODY}</xiegent-lead429>`);
});

function isolateSlot(t, key) {
	const previous = Object.getOwnPropertyDescriptor(globalThis, key);
	delete globalThis[key];
	t.after(() => {
		if (previous) Object.defineProperty(globalThis, key, previous);
		else delete globalThis[key];
	});
}

test("independent module copies share one state even when the slot starts invalid", async t => {
	const key = Symbol.for("xiegent.lead429.v1");
	isolateSlot(t, key);
	const a = await import("../extensions/xiegent-review/lead-429/lead-429.ts?copy=a");
	const b = await import("../extensions/xiegent-review/lead-429/lead-429.ts?copy=b");
	assert.equal(a.LEAD429_STATE_KEY, key);
	for (const invalid of [undefined, null, "invalid", 7]) {
		globalThis[key] = invalid;
		const state = a.lead429State();
		assert.deepEqual(state, { total: 0, streak: 0, streakProvider: null, timer: null, gen: 0, pending: null });
		assert.equal(state, globalThis[key]);
		assert.equal(state, b.lead429State());
		state.total++;
		assert.equal(b.lead429State().total, 1);
	}
});

test("lead429 needs a leaf and excludes the next follow-up owner on that leaf", t => {
	isolateSlot(t, FOLLOWUP_CLAIM_KEY);
	assert.equal(claimFollowup(undefined, "lead429"), false);
	assert.equal(claimFollowup("K", "lead429"), true);
	assert.equal(claimFollowup("K", "continue"), false);
	assert.equal(claimFollowup("fresh", "other"), false);
});

function fakePi() {
	const handlers = new Map(), messages = [], userMessages = [], commands = [];
	const api = {
		on: (name, fn) => handlers.set(name, [...handlers.get(name) ?? [], fn]),
		sendMessage: (...args) => messages.push(args), sendUserMessage: (...args) => userMessages.push(args),
		registerCommand: (...args) => commands.push(args),
	};
	return { api, handlers, messages, userMessages, commands, async emit(name, event, ctx) {
		for (const fn of handlers.get(name) ?? []) await fn(event, ctx);
	} };
}

async function setup(t, env = {}) {
	for (const key of [lead.LEAD429_STATE_KEY, FOLLOWUP_CLAIM_KEY, Symbol.for("xiegent.auto-reload.v1"), Symbol.for("xiegent.orcaWorker.v1")]) isolateSlot(t, key);
	const stderr = t.mock.method(process.stderr, "write", () => true);
	t.after(() => assert.equal(stderr.mock.callCount(), 0));
	let time = NOW;
	const timers = [], notices = [];
	const deps = {
		env, now: () => time,
		setTimer(fn, ms) {
			const h = { fn, due: time + ms, active: true, unrefs: 0, unref() { this.unrefs++; } };
			timers.push(h);
			return h;
		},
		clearTimer: h => { h.active = false; },
	};
	const advance = ms => {
		time += ms;
		for (const h of timers) if (h.active && h.due <= time) { h.active = false; h.fn(); }
	};
	const ctx = { model: { provider: F.provider, id: F.model }, hasUI: true, isIdle: () => true, hasPendingMessages: () => false,
		ui: { notify: (...args) => notices.push(args), getEditorText: () => "" },
		sessionManager: { getBranch: () => [user("A 해줘"), F], getLeafId: () => "A" } };
	const pi = fakePi();
	createLead429(deps)(pi.api);
	return { pi, ctx, deps, timers, advance, notices, settle: (event = {}) => pi.emit("agent_settled", event, ctx) };
}

const resume = [{ customType: "xiegent-lead429", content: lead.RESUME_MESSAGE, display: true }, { triggerTurn: true }];

test("wait resumes exactly once at reset plus margin, without a user message", async t => {
	const { pi, settle, advance, timers, notices } = await setup(t);
	await settle();
	assert.deepEqual(notices, [["[xiegent-lead-429] anthropic-2/claude-opus-5-5 한도(429)로 멈춤. 12-08 17:20Z쯤 자동으로 이어 갑니다. 끄기: XIEGENT_LEAD_429=off", "info"]]);
	assert.deepEqual(timers.map(h => [h.due - NOW, h.unrefs]), [[247625, 1]]);
	for (const owner of ["continue", "replycheck", "handoff"]) assert.equal(claimFollowup("A", owner), false);
	advance(247624);
	assert.deepEqual(pi.messages, []);
	advance(1);
	advance(247625);
	assert.deepEqual(pi.messages, [resume]);
	assert.deepEqual(pi.userMessages, []);
	assert.deepEqual(pi.commands, []);
	assert.deepEqual(lead.lead429State(), { total: 1, streak: 1, streakProvider: F.provider, gen: 1, timer: null, pending: null });
});

for (const [name, changes, reason] of [["unknown reset", { retryAfterMs: undefined }, "풀리는 시각을 알 수 없어"],
	["long reset", { retryAfterMs: 86325000 }, "12-09 17:14Z에 풀립니다. 10분을 넘어"]]) {
	test(`${name} claims the settle and warns without scheduling`, async t => {
		const { ctx, pi, settle, notices, timers } = await setup(t);
		ctx.sessionManager.getBranch = () => [user("A 해줘"), { ...F, ...changes }];
		await settle();
		assert.deepEqual(notices, [[`[xiegent-lead-429] anthropic-2/claude-opus-5-5 한도(429)로 멈춤. ${reason} 자동으로 이어 가지 않습니다. 입력이 필요합니다. 끄기: XIEGENT_LEAD_429=off`, "warning"]]);
		for (const owner of ["continue", "replycheck", "handoff"]) assert.equal(claimFollowup("A", owner), false);
		assert.deepEqual([timers, pi.messages, pi.userMessages], [[], [], []]);
	});
}

test("another owner's claim, missing leaf, stale model and Telegram anchor do not spend a wait or warn", async t => {
	const { ctx, pi, settle, notices, timers } = await setup(t);
	const initial = { ...lead.lead429State() };
	for (const retryAfterMs of [243000, 86325000]) {
		for (const owner of ["replycheck", "continue"]) {
			const key = owner + retryAfterMs;
			ctx.sessionManager.getLeafId = () => key;
			ctx.sessionManager.getBranch = () => [user("A 해줘"), { ...F, retryAfterMs }];
			assert.equal(claimFollowup(key, owner), true);
			await settle();
		}
		ctx.sessionManager.getLeafId = () => undefined;
		await settle();
		for (const [anchor, model] of [["[telegram] A", ctx.model], [null, ctx.model], ["A", undefined], ["A", { provider: "p", id: F.model }]]) {
			const key = `${retryAfterMs}:${anchor}:${model?.provider}`;
			ctx.model = model;
			ctx.sessionManager.getLeafId = () => key;
			ctx.sessionManager.getBranch = () => [...anchor ? [user(anchor), { role: "custom", content: lead.RESUME_MESSAGE }] : [], { ...F, retryAfterMs }];
			await settle();
			assert.equal(claimFollowup(key, "continue"), true);
		}
		ctx.model = { provider: F.provider, id: F.model };
	}
	ctx.sessionManager.getBranch = () => { throw Error("closed session"); };
	await settle();
	assert.deepEqual(lead.lead429State(), initial);
	assert.deepEqual([timers, pi.messages, pi.userMessages, notices], [[], [], [], []]);
});

for (const aborted of [false, true]) {
	test(`a non-429 settle (aborted=${aborted}) ends the provider streak but not the total`, async t => {
		const { ctx, settle, advance, timers, notices } = await setup(t);
		const state = lead.lead429State();
		for (const key of ["first", "second", "third"]) {
			ctx.sessionManager.getLeafId = () => key;
			await settle();
			advance(247625);
		}
		assert.equal(state.streak, 2);
		assert.deepEqual(notices.map(([, level]) => level), ["info", "info", "warning"]);
		assert.match(notices[2][0], /같은 계정 연속 2회/);
		ctx.sessionManager.getBranch = () => [user("A"), aborted ? F : { ...F, stopReason: "stop" }];
		await settle({ aborted });
		assert.deepEqual([state.streak, state.streakProvider, state.total], [0, null, 2]);
		ctx.sessionManager.getLeafId = () => "fourth";
		ctx.sessionManager.getBranch = () => [user("A"), F];
		await settle();
		assert.deepEqual([state.streak, state.streakProvider, state.total, timers.length], [1, F.provider, 3, 3]);
	});
}

test("provider change starts a fresh streak; non-429 cannot restore an exhausted total", async t => {
	const { ctx, settle, advance, timers, notices } = await setup(t);
	const state = lead.lead429State();
	Object.assign(state, { streak: 2, streakProvider: "other", total: 19 });
	await settle();
	advance(247625);
	assert.deepEqual([state.streak, state.total], [1, 20]);
	await settle({ aborted: true });
	ctx.sessionManager.getLeafId = () => "B";
	await settle();
	assert.match(notices[1][0], /누적 20회/);
	assert.deepEqual([notices[1][1], timers.length, state.total], ["warning", 1, 20]);
});

test("a non-429 Orca worker settle clears the provider streak but not the total", async t => {
	const { ctx, settle } = await setup(t, { PI_TASK_DEPTH: "0", ORCA_DISPATCH_ID: "disp_1" });
	const state = lead.lead429State();
	Object.assign(state, { streak: 1, streakProvider: F.provider, total: 3 });
	ctx.sessionManager.getBranch = () => [user("A"), { ...F, stopReason: "stop" }];
	await settle();
	assert.deepEqual([state.streak, state.streakProvider, state.total], [0, null, 3]);
});

test("depth-zero Orca worker spends and claims nothing, even with an existing streak", async t => {
	const { pi, settle, timers, notices } = await setup(t, { PI_TASK_DEPTH: "0", ORCA_DISPATCH_ID: "disp_1" });
	const state = lead.lead429State();
	Object.assign(state, { streak: 1, streakProvider: F.provider, total: 3 });
	const before = { ...state };
	await settle();
	assert.deepEqual(state, before);
	assert.equal(claimFollowup("A", "replycheck"), true);
	assert.deepEqual([timers, notices, pi.messages, pi.commands], [[], [], [], []]);
});

for (const [name, event] of [["agent_start", {}], ["session_tree", { newLeafId: "B", oldLeafId: "A" }],
	...["quit", "new", undefined].map(reason => ["session_shutdown", reason ? { reason } : undefined]),
	["input", { source: "interactive", text: "ping" }], ["input", { source: "rpc", text: "ping" }], ["model_select", {}]]) {
	test(`${name} ${JSON.stringify(event)} cancels before the next run`, async t => {
		const { ctx, pi, settle, advance, timers } = await setup(t);
		await settle();
		const gen = lead.lead429State().gen;
		await pi.emit(name, event, ctx);
		advance(247625);
		assert.equal(timers[0].active, false);
		assert.deepEqual([lead.lead429State().pending, lead.lead429State().timer, lead.lead429State().gen], [null, null, gen + 1]);
		assert.deepEqual(pi.messages, []);
	});
}

test("extension input does not cancel a wait", async t => {
	const { ctx, pi, settle, advance } = await setup(t);
	await settle();
	await pi.emit("input", { source: "extension", text: "status" }, ctx);
	advance(247625);
	assert.deepEqual(pi.messages, [resume]);
});

for (const [reason, change] of [
	["changed leaf without tree event", c => { c.sessionManager.getLeafId = () => "B"; }],
	["busy", c => { c.isIdle = () => false; }], ["queued input", c => { c.hasPendingMessages = () => true; }],
	["changed model without event", c => { c.model.id = "new"; }], ["unfinished input", c => { c.ui.getEditorText = () => "typing"; }],
	["missing idle check", c => { delete c.isIdle; }], ["missing queue check", c => { delete c.hasPendingMessages; }],
	["throwing idle check", c => { c.isIdle = () => { throw Error("closed session"); }; }],
]) {
	test(`expiry fails closed on ${reason}`, async t => {
		const { ctx, pi, settle, advance, notices } = await setup(t);
		await settle();
		change(ctx);
		advance(247625);
		assert.deepEqual(pi.messages, []);
		assert.equal(notices.length, 1);
		assert.equal(lead.lead429State().pending, null);
	});
}

test("a throwing send is consumed and not retried", async t => {
	const { pi, settle, advance } = await setup(t);
	const send = t.mock.method(pi.api, "sendMessage", () => { throw Error("closed session"); });
	await settle();
	advance(247625);
	assert.equal(send.mock.callCount(), 1);
	assert.equal(lead.lead429State().pending, null);
});

for (const env of [{ PI_TASK_DEPTH: "1" }, { XIEGENT_LEAD_429: " off " }, { XIEGENT_LEAD_429: "OFF" }]) {
	test(`disabled factory registers nothing: ${JSON.stringify(env)}`, async t => {
		const { pi } = await setup(t, env);
		assert.equal(pi.handlers.size, 0);
		assert.deepEqual(pi.commands, []);
	});
}

test("injected lead env controls registration despite a child process env", async t => {
	const previous = process.env.PI_TASK_DEPTH;
	process.env.PI_TASK_DEPTH = "1";
	t.after(() => { if (previous === undefined) delete process.env.PI_TASK_DEPTH; else process.env.PI_TASK_DEPTH = previous; });
	const { pi } = await setup(t, {});
	assert.deepEqual([...pi.handlers.keys()], ["session_start", "agent_start", "agent_settled", "session_tree", "session_shutdown", "input", "model_select"]);
	assert.deepEqual(pi.commands, []);
});

test("a throttled unconfirmed reload from a prior settle does not suppress the 429 resume", async t => {
	const { ctx, pi, deps, settle, advance, timers } = await setup(t);
	const dir = tmpDir("lead-429-reload-");
	createAutoReload({ codeDir: dir, agentDir: dir, env: deps.env, now: deps.now })(pi.api);
	await pi.emit("session_start", { reason: "startup" }, ctx);
	assert.equal(requestAutoReload(), true);
	ctx.sessionManager.getBranch = () => [user("A"), { ...F, stopReason: "stop" }];
	await settle(); // The command was sent but the runtime did not reload.
	assert.deepEqual(pi.userMessages, [["/xiegent-reload", { expandPromptTemplates: true }]]);
	advance(59_999);
	ctx.sessionManager.getBranch = () => [user("A"), { ...F, timestamp: deps.now(), retryAfterMs: 100 }];
	await pi.emit("agent_end", {}, ctx);
	await settle();
	assert.equal(pi.userMessages.length, 1);
	assert.equal(timers.length, 1);
	advance(5099);
	assert.deepEqual(pi.messages, []);
	advance(1);
	assert.deepEqual(pi.messages, [resume]);
});

for (const expired of [true, false]) {
	test(`auto-reload goes first and only the new pi resumes (${expired ? "expired reset, slow settle" : "reload already in flight"})`, async t => {
		const { ctx, pi, settle, advance, notices, deps, timers } = await setup(t);
		if (expired) ctx.sessionManager.getBranch = () => [user("A"), { ...F, timestamp: NOW - 1000, retryAfterMs: 100 }];
		pi.api.on("agent_settled", async () => { advance(expired ? 6000 : 1000); });
		const dir = tmpDir("lead-429-reload-");
		const auto = createAutoReload({ codeDir: dir, agentDir: dir, env: deps.env, now: deps.now });
		auto(pi.api);
		await pi.emit("session_start", { reason: "startup" }, ctx);
		assert.equal(requestAutoReload(), true);
		if (!expired) assert.equal(getAutoReloadState().sendIfDue(ctx), true);
		await settle();
		assert.deepEqual(pi.userMessages, [["/xiegent-reload", { expandPromptTemplates: true }]]);
		assert.deepEqual(pi.messages, []);
		assert.equal(timers.length, 0, "a settle handler can outlast the five-second margin");
		const state = lead.lead429State();
		assert.equal(state.pending.fireAt, NOW + (expired ? 5000 : 247625));
		const next = fakePi();
		const copy = await import("../extensions/xiegent-review/lead-429/index.ts?copy=reload");
		// Registered commands run before `input`: invoke the real /xiegent-reload handler.
		await pi.commands.find(([name]) => name === "xiegent-reload")[1].handler("", { reload: async () => {
			await pi.emit("session_shutdown", { reason: "reload" }, ctx);
			copy.createLead429(deps)(next.api);
			auto(next.api);
			await next.emit("session_start", { reason: "reload" }, ctx);
		} });
		assert.deepEqual([state.total, state.streak, timers.length], [1, 1, 1]);
		const remaining = expired ? 0 : 246625;
		assert.equal(timers[0].due - deps.now(), remaining);
		if (remaining) { advance(remaining - 1); assert.deepEqual(next.messages, []); }
		advance(remaining ? 1 : 0);
		assert.deepEqual(next.messages, [resume]);
		assert.deepEqual(pi.messages, []);
		assert.deepEqual(notices.map(([, level]) => level), ["info", "info"]);
		assert.match(notices[0][0], /^\[xiegent-lead-429\].*쯤 자동으로 이어 갑니다\./);
		assert.match(notices[1][0], /^\[xiegent\].*자동으로 다시 로드했습니다\./);
	});
}

for (const [reason, leaf] of [["reload", "B"], ["new", "A"], [undefined, "A"]]) {
	test(`reload pending is discarded at start reason=${reason} leaf=${leaf}`, async t => {
		const { ctx, deps, pi, settle, advance, timers, notices } = await setup(t);
		await settle();
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
		const next = fakePi();
		createLead429(deps)(next.api);
		ctx.sessionManager.getLeafId = () => leaf;
		await next.emit("session_start", reason ? { reason } : undefined, ctx);
		advance(247625);
		assert.equal(lead.lead429State().pending, null);
		assert.deepEqual([timers.length, notices.length, pi.messages, next.messages], [1, 1, [], []]);
	});
}

test("a stale timer cannot consume the new runtime's wait even if shutdown was missed", async t => {
	const { ctx, deps, pi, settle, advance, timers, notices } = await setup(t);
	await settle();
	const next = fakePi();
	const copy = await import("../extensions/xiegent-review/lead-429/index.ts?copy=new");
	copy.createLead429(deps)(next.api);
	assert.equal(timers[0].active, false);
	await next.emit("session_start", { reason: "reload" }, ctx);
	timers[0].fn();
	advance(247625);
	assert.deepEqual([pi.messages, next.messages, notices.length], [[], [resume], 1]);
});
