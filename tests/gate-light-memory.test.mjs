import assert from "node:assert/strict";
import { test } from "node:test";
import xiegentGate from "../extensions/xiegent-guard/gate/index.ts";
import { checkpointData, emptyLightMemory, maskedPrompt, RECENT_MAX, restoreLightMemory, seedLightMemoryFromBranch } from "../extensions/xiegent-guard/gate/light-verdict.ts";

const HEAVY = "Design and implement a distributed lock with leader election across all our services, and migrate the production database schema with zero downtime";
const IMPLEMENT = "Great, now please implement it.";
const OK = "ok go ahead";
const user = (content) => ({ type: "message", message: { role: "user", content } });
const checkpoint = (data) => ({ type: "custom", customType: "xiegent-light", data });
const heavyData = { v: 1, anchor: HEAVY, workLight: false };

function wire(getBranch = () => [], host) {
	const entries = [];
	const seen = [];
	const questions = [];
	const handlers = {};
	xiegentGate({
		on: (event, handler) => { handlers[event] = handler; },
		registerTool() {},
		...(host ?? { appendEntry: (customType, data) => entries.push({ type: "custom", customType, data }) }),
	}, {
		env: {}, now: () => 1000,
		classify: async (text) => {
			seen.push(text);
			return { hardReported: true, tierProbs: { hard: text.includes("distributed lock") ? 0.95 : 0.05 }, risky: false };
		},
		classifyContext: async ({ state, questions: q }) => {
			const name = q.work ? "work" : "separate";
			questions.push([name, state.text]);
			const newWork = q.work && !["hello", OK, "yes"].includes(state.text);
			return { stopReason: "stop", answers: { [name]: { probability: newWork ? 0.95 : 0.05 } } };
		},
	});
	const ctx = { cwd: process.cwd(), sessionManager: { getBranch } };
	return {
		entries, seen, questions,
		async turn(prompt) {
			await handlers.before_agent_start({ prompt, messageType: "user" }, ctx);
			return handlers.tool_call({ toolName: "edit", input: { path: "src/a.ts" } }, ctx);
		},
	};
}

function planRequired(result) {
	assert.equal(result?.block, true);
	assert.match(result.reason, /parallel_plan/);
}

test("R8 수락된 판정은 세 필드만 저장하고 recent만 바뀌면 다시 쓰지 않는다", async () => {
	const g = wire();
	planRequired(await g.turn(HEAVY));
	assert.deepEqual(g.entries, [checkpoint(heavyData)]);
	planRequired(await g.turn(OK));
	assert.deepEqual(g.entries, [checkpoint(heavyData)]);

	const light = wire();
	assert.equal(await light.turn(IMPLEMENT), undefined);
	assert.deepEqual(light.entries, [checkpoint({ v: 1, anchor: IMPLEMENT, workLight: true })]);

	const unrated = wire();
	planRequired(await unrated.turn(OK));
	assert.deepEqual(unrated.entries, [checkpoint({ v: 1, anchor: "", workLight: null })]);
});

test("R8 재개 대조: HEAVY 항목 하나만으로 짧은 답 30개·붙여넣기 5개·긴 답 30개 뒤 편집을 막는다", async () => {
	const a = wire();
	planRequired(await a.turn(HEAVY));
	const [entry] = a.entries;
	for (const [count, size] of [[30, 5], [5, 1900], [30, 81]]) {
		const replies = Array.from({ length: count }, (_, i) => user(`r${i}`.padEnd(size, "x")));
		const past = [user("hello there"), user(HEAVY)];
		const control = wire(() => [...past, ...replies]);
		assert.equal(await control.turn(IMPLEMENT), undefined);
		assert.ok(control.seen.at(-1).includes(replies.at(-1).message.content));
		assert.ok(!control.seen.at(-1).includes(HEAVY));

		const resumed = wire(() => [...past, entry, ...replies]);
		planRequired(await resumed.turn(IMPLEMENT));
		const joined = resumed.seen.at(-1);
		assert.ok(joined.includes(HEAVY) && joined.includes(replies.at(-1).message.content));
		assert.ok(!joined.includes("hello there"));
		assert.equal(resumed.entries.length, 0, "복원한 앵커가 그대로면 같은 항목을 다시 쓰지 않는다");
	}
});

test("R8 위조 3종: 문맥 없는 후속은 항목 없는 분기와 동일하게 막힌다", async () => {
	const control = wire();
	const expected = await control.turn(OK);
	planRequired(expected);
	for (const data of [{ v: 1, anchor: "", workLight: true }, { v: 1, anchor: "", workLight: null }, { v: 1, anchor: "x", workLight: true }]) {
		const g = wire(() => [checkpoint(data)]);
		assert.deepEqual(await g.turn(OK), expected);
		assert.deepEqual(g.seen, control.seen);
		assert.deepEqual(g.questions, control.questions);
	}
});

test("R8 가장 새 항목이 무효·light면 이전 heavy 대신 분기 메시지만 쓴다", async () => {
	for (const invalid of [null, { ...heavyData, v: 2 }, { ...heavyData, workLight: true }, { ...heavyData, workLight: null }]) {
		const g = wire(() => [checkpoint(heavyData), user("branch message"), checkpoint(invalid)]);
		assert.equal(await g.turn(OK), undefined);
		assert.equal(g.seen.at(-1), `branch message\n---\n${OK}`);
	}
});

test("R8 앵커 메시지 앞의 항목: 앵커 중복과 주입 봉투를 제외한다", async () => {
	const g = wire(() => [user("before checkpoint"), checkpoint(heavyData), user(HEAVY), user("<task-question>ignored</task-question>"), user("after checkpoint")]);
	planRequired(await g.turn(IMPLEMENT));
	assert.equal(g.seen.at(-1), [HEAVY, "after checkpoint", IMPLEMENT].join("\n---\n"));
});

test("R8 저장·복원 모두 비밀을 마스킹하고 최장 항목도 4300자 이하이다", async () => {
	const key = "sk" + "-" + "B".repeat(30);
	const anchor = `${HEAVY} ${key}`;
	const masked = HEAVY + " [" + "REDACTED:api-key]";
	const g = wire();
	planRequired(await g.turn(anchor));
	assert.deepEqual(g.entries, [checkpoint({ ...heavyData, anchor: masked })]);
	assert.ok(!JSON.stringify(g.entries).includes(key));

	const resumed = wire(() => [checkpoint({ ...heavyData, anchor })]);
	planRequired(await resumed.turn(IMPLEMENT));
	assert.equal(resumed.seen.at(-1), `${masked}\n---\n${IMPLEMENT}`);
	assert.ok(!JSON.stringify([...resumed.seen, ...resumed.questions]).includes(key));

	const max = wire();
	assert.equal(await max.turn('"'.repeat(2007)), undefined);
	const data = max.entries[0].data;
	assert.equal(data.anchor.length, 2007);
	assert.ok(JSON.stringify(data).length <= 4300);
	assert.ok(JSON.stringify({ ...data, anchor: '"'.repeat(2007) }).length <= 4300);
});

test("R8 appendEntry 없음·예외는 허용·차단을 바꾸지 않고 stderr에 쓰지 않는다", async (t) => {
	const stderr = t.mock.method(process.stderr, "write", () => true);
	const throwing = t.mock.fn(() => { throw new Error("session unavailable"); });
	for (const host of [{}, { appendEntry: throwing }]) {
		const g = wire(undefined, host);
		assert.equal(await g.turn(IMPLEMENT), undefined);
		planRequired(await g.turn(HEAVY));
	}
	assert.equal(throwing.mock.callCount(), 2);
	assert.equal(stderr.mock.callCount(), 0);
});

test("R8 항목 없는 메시지 30000개를 3초 안에 시드한다", async () => {
	const branch = [user(HEAVY), ...Array.from({ length: 29999 }, (_, i) => user(`reply ${i}`))];
	const g = wire(() => branch);
	const start = performance.now();
	planRequired(await g.turn(OK));
	assert.ok(performance.now() - start < 3000);
});

test("R9 늦은 시드: 분기→로컬 순서, hello 중복 제거, 셋째 턴 재조회 없음", async () => {
	const branch = [user(HEAVY), { type: "message", message: { role: "assistant", content: "Which database?" } }, user("hello")];
	for (const recovered of [false, true]) {
		let calls = 0;
		const g = wire(() => {
			if (++calls === 1) throw new Error("not ready");
			return recovered ? branch : [];
		});
		planRequired(await g.turn("hello"));
		const reply = await g.turn(OK);
		const history = recovered ? [HEAVY, "hello", OK] : ["hello", OK];
		assert.equal(g.seen.at(-1), history.join("\n---\n"));
		if (recovered) planRequired(reply);
		else assert.equal(reply, undefined);
		const next = await g.turn(IMPLEMENT);
		assert.equal(g.seen.at(-1), [...history, IMPLEMENT].join("\n---\n"));
		if (recovered) planRequired(next);
		else assert.equal(next, undefined);
		assert.equal(calls, 2);
	}
});

test("R9 복원할 heavy 항목이 없으면 로컬 앵커와 판정을 유지한다", async () => {
	let calls = 0;
	const g = wire(() => ++calls === 1 ? undefined : []);
	assert.equal(await g.turn(IMPLEMENT), undefined);
	assert.equal(await g.turn(OK), undefined);
	assert.equal(g.seen.at(-1), `${IMPLEMENT}\n---\n${OK}`);
	assert.deepEqual(g.entries, [checkpoint({ v: 1, anchor: IMPLEMENT, workLight: true })]);
});

test("R9 병합은 분기 꼬리에서 겹친 로컬 메시지만 항목당 한 번 소모한다", async () => {
	const past = [OK, HEAVY, "past two", "past three", "hello", "yes"];
	let calls = 0;
	const g = wire(() => ++calls <= 4 ? undefined : past.map(user));
	for (const reply of ["hello", "yes", "hello", OK]) await g.turn(reply);
	planRequired(await g.turn(IMPLEMENT));
	assert.equal(g.seen.at(-1), [...past, "hello", OK, IMPLEMENT].join("\n---\n"));
});

test("R9 비배열 분기(undefined·객체)는 프롬프트마다 한 번 재시도한다", async () => {
	for (const invalid of [undefined, {}]) {
		let calls = 0;
		const g = wire(() => { calls++; return invalid; });
		planRequired(await g.turn(OK));
		assert.equal(calls, 1);
		assert.equal(await g.turn(IMPLEMENT), undefined);
		assert.equal(calls, 2);
		assert.equal(g.entries.length, 0);
	}
});

test("R9 시드 실패 중 저장 0회, 복구한 heavy 항목은 로컬 light보다 우선한다", async () => {
	const branch = [user(HEAVY), checkpoint(heavyData)];
	let calls = 0;
	const append = (customType, data) => branch.push({ type: "custom", customType, data });
	const g = wire(() => {
		if (++calls === 1) throw new Error("unavailable");
		return branch;
	}, { appendEntry: append });
	assert.equal(await g.turn(IMPLEMENT), undefined, "첫 로컬 판정은 light로 수락됨");
	assert.equal(branch.length, 2, "실패 중 저장하면 기존 heavy 항목을 가린다");
	planRequired(await g.turn(OK));
	assert.deepEqual(g.seen, [IMPLEMENT], "복원한 heavy의 후속은 난이도 평가 없이 막는다");
	assert.deepEqual(g.questions.at(-1), ["work", OK]);
	planRequired(await g.turn(IMPLEMENT));
	assert.equal(g.seen.at(-1), [HEAVY, OK, IMPLEMENT].join("\n---\n"));
	assert.equal(calls, 2);
});

test("R8 seedLightMemoryFromBranch: 빈 브랜치는 로컬 기억을 그대로 두고 lastEntry가 없다", () => {
	const local = { anchor: "", workLight: null, recent: ["a"] };
	assert.deepEqual(seedLightMemoryFromBranch([], local), { memory: local });
	assert.deepEqual(seedLightMemoryFromBranch([user("one"), user("two")], emptyLightMemory()).memory.recent, ["one", "two"]);
});

test("R8 seedLightMemoryFromBranch: 깨진 체크포인트는 무시하고 이전 heavy도 대체한다", () => {
	for (const data of [null, "str", { v: 1 }, { v: 1, anchor: HEAVY }, { v: 1, anchor: HEAVY, workLight: true }]) {
		const r = seedLightMemoryFromBranch([checkpoint(heavyData), checkpoint(data), user("hi")], emptyLightMemory());
		assert.deepEqual(r, { memory: { anchor: "", workLight: null, recent: ["hi"] } });
	}
});

test("R8 seedLightMemoryFromBranch: 가장 최근 체크포인트를 쓰고 그 뒤 메시지만 모은다", () => {
	const older = { v: 1, anchor: "older heavy task", workLight: false };
	const r = seedLightMemoryFromBranch([user("before"), checkpoint(older), user("mid"), checkpoint(heavyData), user("after")], emptyLightMemory());
	assert.deepEqual(r.memory, { anchor: HEAVY, workLight: false, recent: ["after"] });
	assert.equal(r.lastEntry, JSON.stringify({ v: 1, anchor: HEAVY, workLight: false }));
});

test("R8 seedLightMemoryFromBranch: 앵커와 같은 메시지 중복은 제외한다", () => {
	const r = seedLightMemoryFromBranch([checkpoint(heavyData), user(HEAVY), user("x"), user(HEAVY)], emptyLightMemory());
	assert.deepEqual(r.memory.recent, ["x"]);
});

test("R8 seedLightMemoryFromBranch: 체크포인트 뒤 메시지가 RECENT_MAX 초과면 최근 것만, 체크포인트 없으면 가장 오래된 것도 보존한다", () => {
	const msgs = Array.from({ length: RECENT_MAX + 6 }, (_, i) => user(`m${i}`));
	const withCp = seedLightMemoryFromBranch([checkpoint(heavyData), ...msgs], emptyLightMemory());
	assert.deepEqual(withCp.memory.recent, msgs.slice(-RECENT_MAX).map((m) => m.message.content));
	const noCp = seedLightMemoryFromBranch(msgs, emptyLightMemory()).memory.recent;
	assert.equal(noCp.length, RECENT_MAX);
	assert.equal(noCp[0], "m0");
	assert.equal(noCp.at(-1), `m${RECENT_MAX + 5}`);
});

test("R8 checkpointData는 세 필드만 저장하고 복원과 왕복한다", () => {
	assert.deepEqual(checkpointData({ anchor: HEAVY, workLight: false, recent: ["x"] }), heavyData);
	assert.deepEqual(restoreLightMemory(checkpointData({ anchor: HEAVY, workLight: false, recent: [] })), { anchor: HEAVY, workLight: false, recent: [] });
});

test("R8 복원 검증: v1·NUL 없는 1~2016자 앵커·false만 받으며 recent는 무시한다", () => {
	for (const bad of [null, undefined, 1, { ...heavyData, v: 2 }, { anchor: "x", workLight: true }, { anchor: "x", workLight: false },
		...[42, "", "x\u0000y", "x".repeat(2017)].map((anchor) => ({ ...heavyData, anchor })),
		...[true, null, "false", 1, undefined].map((workLight) => ({ ...heavyData, workLight })),
	]) assert.equal(restoreLightMemory(bad), undefined);
	for (const anchor of ["x", "x".repeat(2016)]) {
		for (const extra of [{}, { recent: "broken", other: 1 }, { recent: ["injected"] }]) {
			assert.deepEqual(restoreLightMemory({ ...heavyData, anchor, ...extra }), { anchor, workLight: false, recent: [] });
		}
	}
});

test("restored and seeded prompts are masked on the raw text before control characters become spaces", () => {
	// A control character inside a secret value used to become a space first, so the masker saw two short pieces.
	const assignment = ["DEMO", "_TOKEN="].join("");
	const value = ["ABC", "\u0001", "B".repeat(12)].join("");
	const raw = `${HEAVY}: ${assignment}${value}`;
	const expected = `${HEAVY}: ${assignment}` + ["[", "REDACTED", ":secret]"].join("");
	assert.equal(maskedPrompt(raw), expected);
	const seeded = seedLightMemoryFromBranch([user(raw)], emptyLightMemory()).memory;
	assert.ok(!JSON.stringify(seeded).includes("B".repeat(12)), "seeded memory must not keep the secret tail");
	assert.equal(maskedPrompt("plain\u0007text"), "plain text"); // control characters still become spaces
});
