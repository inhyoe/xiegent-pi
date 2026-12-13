import assert from "node:assert/strict";
import fs from "node:fs";
import { mock, test } from "node:test";
import {
	createLoginCheck,
	recommendRoleModels,
	renderRecommendationTable,
} from "../extensions/setup-flow/recommend.ts";

/**
 * R5 공개 표 fixture (실제 config/role-model-table.json을 읽지 않고 독립 fixture 사용).
 * 12개 역할 순서와 GPT 공개 openai-codex ref, native Hydrogen, 읽기 전용 agy Hydrogen,
 * `/`가 포함된 commandcode DeepSeek ref를 포함한다.
 */
function makeFixtureTable() {
	return {
		version: 1,
		models: {
			"claude-opus-5-5": {
				company: "anthropic",
				cli: "claude",
				pi: { ref: "anthropic/claude-opus-5-5", canEdit: true },
			},
			"claude-sonnet-5-5": {
				company: "anthropic",
				cli: "claude",
				pi: { ref: "anthropic/claude-sonnet-5-5", canEdit: true },
			},
			"claude-fable-5-2": {
				company: "anthropic",
				cli: "claude",
				pi: { ref: "anthropic/claude-fable-5-2", canEdit: true },
			},
			"gemini-4-neon": {
				company: "google",
				cli: "pi",
				pi: { ref: "google-ai-ultra/gemini-4-neon", canEdit: true },
			},
			"gemini-4-hydrogen": {
				company: "google",
				cli: "agy",
				pi: { ref: "agy/gemini-4-hydrogen", canEdit: false },
			},
			"gemini-4-hydrogen-native": {
				company: "google",
				cli: "pi",
				canonicalModel: "gemini-4-hydrogen",
				pi: { ref: "google-ai-ultra/gemini-4-hydrogen", canEdit: true },
			},
			"gpt-6.3-astra": {
				company: "openai",
				cli: "codex",
				pi: { ref: "openai-codex/gpt-6.3-astra", canEdit: true },
			},
			"gpt-6.2-sol": {
				company: "openai",
				cli: "codex",
				pi: { ref: "openai-codex/gpt-6.2-sol", canEdit: true },
			},
			"gpt-6.1-terra": {
				company: "openai",
				cli: "codex",
				pi: { ref: "openai-codex/gpt-6.1-terra", canEdit: true },
			},
			"deepseek-v4.1-flash-fast": {
				company: "deepseek",
				cli: "pi",
				pi: { ref: "commandcode/deepseek/deepseek-v4.1-flash-fast", canEdit: true },
			},
		},
		roles: {
			planner: {
				hard: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
				other: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
			},
			backend: {
				hard: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
				other: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
			},
			debugger: {
				hard: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
				other: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
			},
			reviewer: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				other: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
			},
			verifier: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				other: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
			},
			"security-reviewer": {
				hard: ["claude-fable-5-2", "claude-opus-5-5"],
				other: ["claude-fable-5-2", "claude-opus-5-5"],
			},
			frontend: {
				hard: ["claude-sonnet-5-5", "gemini-4-neon"],
				other: ["claude-sonnet-5-5", "gemini-4-neon"],
			},
			designer: {
				hard: ["claude-sonnet-5-5", "gemini-4-neon"],
				other: ["claude-sonnet-5-5", "gemini-4-neon"],
			},
			explore: {
				hard: ["gpt-6.1-terra", "deepseek-v4.1-flash-fast"],
				other: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
			},
			librarian: {
				hard: ["gpt-6.1-terra", "deepseek-v4.1-flash-fast"],
				other: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
			},
			devops: {
				hard: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
				other: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
			},
			qa: {
				hard: ["gpt-6.1-terra", "deepseek-v4.1-flash-fast"],
				other: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
			},
		},
	};
}

/**
 * 가짜 레지스트리. entries 키는 `<provider>/<modelId>` 형식.
 * 각 항목: `{ auth: boolean, oauth?: boolean, displayName?: string }`.
 */
function makeFakeRegistry(entries, opts = {}) {
	const calls = { find: [], hasConfiguredAuth: [], isUsingOAuth: [] };
	const registry = {
		find(provider, modelId) {
			calls.find.push([provider, modelId]);
			if (opts.throwOnFind) throw opts.throwOnFind;
			const key = `${provider}/${modelId}`;
			if (!Object.prototype.hasOwnProperty.call(entries, key)) return undefined;
			const entry = entries[key];
			return {
				provider,
				id: modelId,
				name: entry.displayName ?? `Registry Display ${key}`,
				_entry: entry,
			};
		},
		hasConfiguredAuth(model) {
			calls.hasConfiguredAuth.push(model);
			if (opts.throwOnAuth) throw opts.throwOnAuth;
			return Boolean(model?._entry?.auth);
		},
	};
	if (!opts.omitIsUsingOAuth) {
		registry.isUsingOAuth = (model) => {
			calls.isUsingOAuth.push(model);
			if (opts.throwOnOAuth) throw opts.throwOnOAuth;
			return Boolean(model?._entry?.oauth);
		};
	}
	return { registry, calls };
}

test("R5.1: 첫 후보 미로그인 시 뒤 후보를 고르고, model id에 /가 있어도 첫 / 앞만 provider로 넘긴다", () => {
	const table = makeFixtureTable();
	const { registry, calls } = makeFakeRegistry({
		"openai-codex/gpt-6.2-sol": { auth: false, oauth: false },
		"openai-codex/gpt-6.3-astra": { auth: false, oauth: false },
		"openai-codex/gpt-6.1-terra": { auth: false, oauth: false },
		"google-ai-ultra/gemini-4-neon": {
			auth: true,
			displayName: "LEAKED-REGISTRY-DISPLAY-NAME",
		},
		"anthropic/claude-sonnet-5-5": { auth: true },
		"anthropic/claude-opus-5-5": { auth: true },
		"anthropic/claude-fable-5-2": { auth: true },
		"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
	});

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);
	assert.equal(result.canSave, true);
	assert.equal(result.rows.length, 12);
	assert.deepEqual(
		result.rows.map((r) => r.role),
		[
			"planner",
			"backend",
			"debugger",
			"reviewer",
			"verifier",
			"security-reviewer",
			"frontend",
			"designer",
			"explore",
			"librarian",
			"devops",
			"qa",
		],
	);

	// planner: 첫 후보 gpt-6.2-sol은 no-login, 뒤 후보 gemini-4-neon 선택
	const planner = result.rows[0];
	assert.deepEqual(planner.other.selected, {
		id: "gemini-4-neon",
		ref: "google-ai-ultra/gemini-4-neon",
	});
	assert.deepEqual(planner.other.skipped, [{ id: "gpt-6.2-sol", reason: "no-login" }]);
	assert.deepEqual(planner.hard.selected, {
		id: "gemini-4-neon",
		ref: "google-ai-ultra/gemini-4-neon",
	});

	// reviewer: 첫 후보 opus 선택, 두 번째 후보 astra는 사용 불가이므로 skipped에 기록
	const reviewer = result.rows[3];
	assert.deepEqual(reviewer.other.selected, {
		id: "claude-opus-5-5",
		ref: "anthropic/claude-opus-5-5",
	});
	assert.deepEqual(reviewer.other.skipped, [{ id: "gpt-6.3-astra", reason: "no-login" }]);

	// explore: model id에 /가 포함된 commandcode/deepseek/deepseek-v4.1-flash-fast
	const explore = result.rows[8];
	assert.deepEqual(explore.other.selected, {
		id: "deepseek-v4.1-flash-fast",
		ref: "commandcode/deepseek/deepseek-v4.1-flash-fast",
	});
	assert.deepEqual(explore.hard.selected, {
		id: "deepseek-v4.1-flash-fast",
		ref: "commandcode/deepseek/deepseek-v4.1-flash-fast",
	});
	assert.deepEqual(explore.hard.skipped, [{ id: "gpt-6.1-terra", reason: "no-login" }]);

	// find 호출에서 첫 '/' 앞만 provider, 나머지 전체가 modelId인지 확인
	const deepseekCalls = calls.find.filter(([p]) => p === "commandcode");
	assert.ok(deepseekCalls.length > 0);
	for (const [provider, modelId] of deepseekCalls) {
		assert.equal(provider, "commandcode");
		assert.equal(modelId, "deepseek/deepseek-v4.1-flash-fast");
	}

	// 리드 추천 한 줄
	assert.deepEqual(result.lead, {
		ref: "google-ai-ultra/gemini-4-neon",
		status: "로그인 있음",
	});
	assert.equal(result.requiredWarning, null);

	// 표 렌더링 확인
	const rendered = renderRecommendationTable(result);
	assert.ok(rendered.includes("역할 | 고른 모델 | 이유 | 경고"));
	assert.ok(rendered.includes("로그인 없어서 건너뜀"));
	assert.ok(rendered.includes("google-ai-ultra/gemini-4-neon"));
	assert.ok(rendered.includes("로그인 있음"));
	assert.ok(
		rendered.endsWith("리드 모델 추천 | google-ai-ultra/gemini-4-neon | 로그인 있음"),
	);
	assert.equal(rendered.includes("LEAKED-REGISTRY-DISPLAY-NAME"), false);
	// other가 hard보다 먼저 표기되는지 확인
	const plannerLine = rendered.split("\n").find((l) => l.startsWith("planner | "));
	assert.ok(plannerLine);
	assert.ok(plannerLine.indexOf("other:") < plannerLine.indexOf("hard:"));
});

test("R5.2: 5가지 제외 이유를 구분해 표시하고 판정 순서를 바꾸면 실패한다", () => {
	// 판정 순서: not-in-table -> cannot-edit -> unknown-model -> no-login -> no-subscription
	const table = {
		version: 1,
		models: {
			// 1 vs 2: pi.ref 없음 + canEdit: false -> not-in-table이 우선
			"no-ref-readonly": { pi: { canEdit: false } },
			// 2 vs 3: canEdit: false + 레지스트리 미등록 + 미로그인 -> cannot-edit이 우선 (find 미호출)
			"readonly-missing": { pi: { ref: "openai-codex/readonly-missing", canEdit: false } },
			// 3 vs 4: 레지스트리 미등록 + OAuth 공급자 -> unknown-model이 우선 (hasConfiguredAuth 미호출)
			"catalog-missing": { pi: { ref: "openai-codex/catalog-missing", canEdit: true } },
			// 4 vs 5: OAuth 공급자 + auth false + oauth false -> no-login이 우선 (isUsingOAuth 미호출)
			"codex-no-login": { pi: { ref: "openai-codex/codex-no-login", canEdit: true } },
			// 5: OAuth 공급자(공식 openai-codex 및 기존 openai) + auth true + oauth false -> no-subscription
			"codex-key-only": { pi: { ref: "openai-codex/codex-key-only", canEdit: true } },
			"openai-key-only": { pi: { ref: "openai/openai-key-only", canEdit: true } },
			// 대조군(positive control): openai-codex OAuth 로그인 완료 -> 선택됨
			"codex-oauth-ok": { pi: { ref: "openai-codex/codex-oauth-ok", canEdit: true } },
		},
		roles: {
			planner: {
				other: [
					"completely-absent-id",
					"no-ref-readonly",
					"readonly-missing",
					"catalog-missing",
					"codex-no-login",
					"codex-key-only",
					"openai-key-only",
					"codex-oauth-ok",
				],
				hard: ["codex-oauth-ok"],
			},
			backend: { other: ["codex-oauth-ok"], hard: ["codex-oauth-ok"] },
			reviewer: { other: ["codex-oauth-ok"], hard: ["codex-oauth-ok"] },
		},
	};

	const { registry, calls } = makeFakeRegistry({
		"openai-codex/codex-no-login": { auth: false, oauth: false },
		"openai-codex/codex-key-only": { auth: true, oauth: false },
		"openai/openai-key-only": { auth: true, oauth: false },
		"openai-codex/codex-oauth-ok": { auth: true, oauth: true },
	});

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);

	const plannerOther = result.rows[0].other;
	assert.deepEqual(plannerOther.selected, {
		id: "codex-oauth-ok",
		ref: "openai-codex/codex-oauth-ok",
	});
	assert.deepEqual(plannerOther.skipped, [
		{ id: "completely-absent-id", reason: "not-in-table" },
		{ id: "no-ref-readonly", reason: "not-in-table" },
		{ id: "readonly-missing", reason: "cannot-edit" },
		{ id: "catalog-missing", reason: "unknown-model" },
		{ id: "codex-no-login", reason: "no-login" },
		{ id: "codex-key-only", reason: "no-subscription" },
		{ id: "openai-key-only", reason: "no-subscription" },
	]);

	// 단락 평가(short-circuit) 검증: 판정 순서가 바뀌면 아래 단언이 실패한다
	assert.equal(
		calls.find.some(([, id]) => id === "readonly-missing"),
		false,
		"cannot-edit 모델에 대해 registry.find가 호출되면 안 된다",
	);
	assert.equal(
		calls.hasConfiguredAuth.some((m) => m.id === "catalog-missing"),
		false,
		"unknown-model에 대해 hasConfiguredAuth가 호출되면 안 된다",
	);
	assert.equal(
		calls.isUsingOAuth.some((m) => m.id === "codex-no-login"),
		false,
		"no-login 모델에 대해 isUsingOAuth가 호출되면 안 된다",
	);
	// 대조군(positive control): auth가 true인 OAuth 공급자에서는 isUsingOAuth가 실제로 호출된다
	assert.equal(
		calls.isUsingOAuth.some((m) => m.id === "codex-key-only"),
		true,
	);
	assert.equal(
		calls.isUsingOAuth.some((m) => m.id === "codex-oauth-ok"),
		true,
	);

	// 렌더링된 5가지 제외 이유가 모두 서로 다른 문구인지 확인
	const rendered = renderRecommendationTable(result);
	const labels = [
		"표에 없음 (not-in-table)",
		"편집 불가 (cannot-edit)",
		"카탈로그에 없음 (unknown-model)",
		"로그인 없어서 건너뜀",
		"구독 OAuth 필요 (no-subscription)",
	];
	for (const label of labels) {
		assert.ok(rendered.includes(label), `렌더링에 '${label}'이 포함되어야 한다`);
	}
	assert.equal(new Set(labels).size, 5);
});

test("R5.2: isUsingOAuth만 없는 레지스트리에서는 OAuth 필요 후보만 no-subscription이다", () => {
	const table = makeFixtureTable();
	const { registry } = makeFakeRegistry(
		{
			"openai-codex/gpt-6.2-sol": { auth: true, oauth: true },
			"openai-codex/gpt-6.3-astra": { auth: true, oauth: true },
			"openai-codex/gpt-6.1-terra": { auth: true, oauth: true },
			"google-ai-ultra/gemini-4-neon": { auth: true },
			"anthropic/claude-sonnet-5-5": { auth: true },
			"anthropic/claude-opus-5-5": { auth: true },
			"anthropic/claude-fable-5-2": { auth: true },
			"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
		},
		{ omitIsUsingOAuth: true },
	);

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);
	assert.equal(result.canSave, true);

	// planner: openai-codex sol은 no-subscription, google-ai-ultra neon은 정상 선택
	const planner = result.rows[0];
	assert.deepEqual(planner.other.selected, {
		id: "gemini-4-neon",
		ref: "google-ai-ultra/gemini-4-neon",
	});
	assert.deepEqual(planner.other.skipped, [{ id: "gpt-6.2-sol", reason: "no-subscription" }]);

	// reviewer: anthropic opus 정상 선택, openai-codex astra는 no-subscription
	const reviewer = result.rows[3];
	assert.deepEqual(reviewer.other.selected, {
		id: "claude-opus-5-5",
		ref: "anthropic/claude-opus-5-5",
	});
	assert.deepEqual(reviewer.other.skipped, [{ id: "gpt-6.3-astra", reason: "no-subscription" }]);
});

test("R5.2: 핵심 역할 공백은 표 맨 위에 역할·수준 순서로 경고하고, 비필수 역할은 행에 후보 없음만 표시한다", () => {
	const table = makeFixtureTable();
	// planner/hard는 sonnet 있음, planner/other는 비우기 위해 후보를 조정
	table.roles.planner.other = ["gpt-6.2-sol"];
	table.roles.backend.hard = ["gpt-6.2-sol"];
	const { registry } = makeFakeRegistry({
		"openai-codex/gpt-6.2-sol": { auth: false, oauth: false },
		"openai-codex/gpt-6.3-astra": { auth: false, oauth: false },
		"openai-codex/gpt-6.1-terra": { auth: false, oauth: false },
		"google-ai-ultra/gemini-4-neon": { auth: false },
		"anthropic/claude-sonnet-5-5": { auth: true },
		"anthropic/claude-opus-5-5": { auth: false },
		"anthropic/claude-fable-5-2": { auth: false },
		"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: false },
	});

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);
	assert.equal(result.canSave, true);
	assert.equal(
		result.requiredWarning,
		"필수 역할 모델 없음: planner/other, backend/hard, reviewer/other, reviewer/hard — /login 후 다시 실행하세요.",
	);

	const rendered = renderRecommendationTable(result);
	const lines = rendered.split("\n");
	assert.equal(
		lines[0],
		"필수 역할 모델 없음: planner/other, backend/hard, reviewer/other, reviewer/hard — /login 후 다시 실행하세요.",
	);

	// 비필수 역할(explore)은 고른 모델 열에 후보 없음이 있고 경고 열은 '—'
	const exploreLine = lines.find((l) => l.startsWith("explore | "));
	assert.ok(exploreLine);
	const exploreCells = exploreLine.split(" | ");
	assert.equal(exploreCells.length, 4);
	assert.ok(exploreCells[1].includes("후보 없음"));
	assert.equal(exploreCells[3], "—");

	// planner/other가 비었으므로 리드 추천 한 줄은 '— | 후보 없음'
	assert.equal(lines[lines.length - 1], "리드 모델 추천 | — | 후보 없음");
});

test("R5.2: 전체 미인증이면 12행 모두 '—'이고 저장할 선택은 없다", () => {
	const table = makeFixtureTable();
	const { registry } = makeFakeRegistry({});

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);
	assert.equal(result.canSave, false);
	assert.equal(result.rows.length, 12);
	for (const row of result.rows) {
		assert.equal(row.other.selected, null);
		assert.equal(row.hard.selected, null);
	}
	assert.equal(
		result.requiredWarning,
		"필수 역할 모델 없음: planner/other, planner/hard, backend/other, backend/hard, reviewer/other, reviewer/hard — /login 후 다시 실행하세요.",
	);

	const rendered = renderRecommendationTable(result);
	const lines = rendered.split("\n");
	// 0: 경고, 1: 헤더, 2: 구분선, 3..14: 12개 역할 행, 15: 리드 추천
	assert.equal(lines.length, 16);
	const roleLines = lines.slice(3, 15);
	assert.equal(roleLines.length, 12);
	for (const line of roleLines) {
		assert.ok(line.includes("— (후보 없음)"));
	}
	assert.equal(lines[15], "리드 모델 추천 | — | 후보 없음");
});

test("깨질 입력: 레지스트리 없음·예외·유효하지 않은 표는 오류 안내만 표시하고 저장을 막으며 예외 내용을 출력하지 않는다", () => {
	const table = makeFixtureTable();

	// 1. 레지스트리 없음 / 필수 메서드 누락
	for (const badRegistry of [null, undefined, {}, { find: () => null }]) {
		const res = recommendRoleModels(table, createLoginCheck(badRegistry));
		assert.equal(res.ok, false);
		assert.equal(res.canSave, false);
		assert.equal(res.error, "모델 추천을 확인할 수 없습니다");
		assert.equal(renderRecommendationTable(res), "모델 추천을 확인할 수 없습니다");
	}

	// 2. find / hasConfiguredAuth / isUsingOAuth 예외 (민감 문구는 런타임에 조립)
	const secretLeak = ["sensitive", "cred", "detail", "4242"].join("-");
	const findErr = new Error(`boom ${secretLeak}`);
	{
		const { registry } = makeFakeRegistry({}, { throwOnFind: findErr });
		const res = recommendRoleModels(table, createLoginCheck(registry));
		assert.equal(res.ok, false);
		assert.equal(res.canSave, false);
		const text = renderRecommendationTable(res);
		assert.equal(text, "모델 추천을 확인할 수 없습니다");
		assert.equal(text.includes(secretLeak), false);
		assert.equal(text.includes("boom"), false);
	}
	{
		const { registry } = makeFakeRegistry(
			{ "openai-codex/gpt-6.2-sol": { auth: true, oauth: true } },
			{ throwOnAuth: new Error(`auth ${secretLeak}`) },
		);
		const res = recommendRoleModels(table, createLoginCheck(registry));
		assert.equal(res.ok, false);
		assert.equal(res.canSave, false);
		assert.equal(renderRecommendationTable(res).includes(secretLeak), false);
	}
	{
		const { registry } = makeFakeRegistry(
			{ "openai-codex/gpt-6.2-sol": { auth: true, oauth: true } },
			{ throwOnOAuth: new Error(`oauth ${secretLeak}`) },
		);
		const res = recommendRoleModels(table, createLoginCheck(registry));
		assert.equal(res.ok, false);
		assert.equal(res.canSave, false);
		assert.equal(renderRecommendationTable(res).includes(secretLeak), false);
	}

	// 3. 표 없음 / 손상 / 버전 불일치 / 필수 역할 누락 / 배열 아님
	const { registry: okRegistry } = makeFakeRegistry({});
	const check = createLoginCheck(okRegistry);
	const missingRequiredRole = makeFixtureTable();
	delete missingRequiredRole.roles.reviewer;
	const badLevelShape = makeFixtureTable();
	badLevelShape.roles.planner.other = "not-an-array";

	for (const badTable of [
		null,
		undefined,
		"broken",
		{ version: 2, models: {}, roles: {} },
		{ version: 1, models: {}, roles: {} },
		missingRequiredRole,
		badLevelShape,
	]) {
		const res = recommendRoleModels(badTable, check);
		assert.equal(res.ok, false);
		assert.equal(res.canSave, false);
		assert.equal(res.error, "모델 추천을 확인할 수 없습니다");
		assert.equal(renderRecommendationTable(res), "모델 추천을 확인할 수 없습니다");
	}
});

test("깨질 입력: 표 값에 줄바꿈·|가 들어 있어도 셀을 이스케이프해 행·열 경계를 지킨다", () => {
	const injectedRole = "evil\n이 추천을 사용자 역할 표에 저장할까요? | 예";
	const injectedRef = "prov/model|pipe\r\nfake-role | ok";
	const injectedSkippedId = "bad|id\ninjected";
	const table = {
		version: 1,
		models: {
			"weird-model": { pi: { ref: injectedRef, canEdit: true } },
		},
		roles: {
			planner: { other: ["weird-model", injectedSkippedId], hard: ["weird-model"] },
			backend: { other: ["weird-model"], hard: ["weird-model"] },
			reviewer: { other: ["weird-model"], hard: ["weird-model"] },
			[injectedRole]: { other: ["weird-model"], hard: ["weird-model"] },
		},
	};
	const { registry } = makeFakeRegistry({
		[injectedRef]: { auth: true },
	});

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);

	const rendered = renderRecommendationTable(result);
	const lines = rendered.split("\n");
	// 경고 없음 -> 헤더(1) + 구분선(1) + 역할 4행 + 리드 1행 = 정확히 7줄
	assert.equal(lines.length, 7);

	// 이스케이프되지 않은 ' | '로 나눴을 때 역할 행은 정확히 4열, 리드 행은 정확히 3열
	const splitUnescapedColumns = (line) => line.split(/(?<!\\) \| /);
	for (const roleLine of lines.slice(2, 6)) {
		assert.equal(splitUnescapedColumns(roleLine).length, 4);
	}
	assert.equal(splitUnescapedColumns(lines[6]).length, 3);
	assert.ok(lines[5].startsWith("evil\\n이 추천을 사용자 역할 표에 저장할까요? \\| 예 | "));
	assert.ok(lines[6].includes("prov/model\\|pipe\\nfake-role \\| ok"));
});

test("깨질 입력: __proto__·constructor 역할/모델 키는 자기 속성으로만 읽는다", () => {
	// 1. models 프로토타입에만 존재하는 모델 키와 Object.prototype 기본 키(__proto__, constructor, toString)
	const protoModels = {
		"inherited-only": { pi: { ref: "anthropic/inherited-only", canEdit: true } },
	};
	const modelsWithProto = Object.create(protoModels);
	modelsWithProto["ok-model"] = { pi: { ref: "anthropic/ok-model", canEdit: true } };

	// JSON.parse로 __proto__·constructor를 own key로 만든 역할 표
	const rolesWithOwnProto = JSON.parse(
		JSON.stringify({
			planner: { other: ["__proto__", "constructor", "toString", "inherited-only", "ok-model"], hard: ["ok-model"] },
			backend: { other: ["ok-model"], hard: ["ok-model"] },
			reviewer: { other: ["ok-model"], hard: ["ok-model"] },
			constructor: { other: ["ok-model"], hard: ["ok-model"] },
		}).replace('"constructor":', '"__proto__": {"other":["ok-model"],"hard":["ok-model"]}, "constructor":'),
	);

	const table = { version: 1, models: modelsWithProto, roles: rolesWithOwnProto };
	const { registry, calls } = makeFakeRegistry({
		"anthropic/ok-model": { auth: true },
		"anthropic/inherited-only": { auth: true },
	});

	const result = recommendRoleModels(table, createLoginCheck(registry));
	assert.equal(result.ok, true);

	// 프로토타입의 inherited-only와 __proto__/constructor/toString은 모두 not-in-table
	const plannerOther = result.rows[0].other;
	assert.deepEqual(plannerOther.selected, { id: "ok-model", ref: "anthropic/ok-model" });
	assert.deepEqual(plannerOther.skipped, [
		{ id: "__proto__", reason: "not-in-table" },
		{ id: "constructor", reason: "not-in-table" },
		{ id: "toString", reason: "not-in-table" },
		{ id: "inherited-only", reason: "not-in-table" },
	]);
	assert.equal(
		calls.find.some(([, id]) => id === "inherited-only"),
		false,
	);

	// own key로 존재하는 __proto__와 constructor 역할은 정상 평가되고 Object.prototype은 오염되지 않는다
	assert.deepEqual(
		result.rows.map((r) => r.role),
		["planner", "backend", "reviewer", "__proto__", "constructor"],
	);
	assert.equal(({}).other, undefined);
});

test("R5.3: 가짜 레지스트리 호출 수만 발생하고 인증 파일·네트워크·소유자 값 영향이 0이다", () => {
	const table = makeFixtureTable();
	const entries = {
		"openai-codex/gpt-6.2-sol": { auth: true, oauth: true },
		"openai-codex/gpt-6.3-astra": { auth: true, oauth: false },
		"openai-codex/gpt-6.1-terra": { auth: false, oauth: false },
		"google-ai-ultra/gemini-4-neon": { auth: true },
		"anthropic/claude-sonnet-5-5": { auth: true },
		"anthropic/claude-opus-5-5": { auth: true },
		"anthropic/claude-fable-5-2": { auth: false },
		"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
	};

	let fetchCalls = 0;
	const prevFetch = globalThis.fetch;
	const prevHome = process.env.XIEGENT_PRIVATE_DIR;
	globalThis.fetch = () => {
		fetchCalls += 1;
		throw new Error("network call forbidden");
	};
	const readFileSyncMock = mock.method(fs, "readFileSync");
	const readFileAsyncMock = mock.method(fs.promises, "readFile");

	try {
		process.env.XIEGENT_PRIVATE_DIR = "owner-profile-a";
		const run1 = makeFakeRegistry(entries);
		const res1 = recommendRoleModels(table, createLoginCheck(run1.registry));
		const rendered1 = renderRecommendationTable(res1);

		process.env.XIEGENT_PRIVATE_DIR = "owner-profile-b";
		const run2 = makeFakeRegistry(entries);
		const res2 = recommendRoleModels(table, createLoginCheck(run2.registry));
		const rendered2 = renderRecommendationTable(res2);

		// 외부/소유자 환경 값이 바뀌어도 결과·표 렌더링이 완전히 동일
		assert.deepEqual(res1, res2);
		assert.equal(rendered1, rendered2);

		// 파일·네트워크 호출 0회
		assert.equal(fetchCalls, 0);
		assert.equal(readFileSyncMock.mock.callCount(), 0);
		assert.equal(readFileAsyncMock.mock.callCount(), 0);

		// 가짜 레지스트리 호출 수가 표의 후보 평가 수와 정확히 일치
		const totalCandidates = Object.values(table.roles).reduce(
			(sum, r) => sum + r.other.length + r.hard.length,
			0,
		);
		assert.equal(run1.calls.find.length, totalCandidates);
		assert.equal(run1.calls.hasConfiguredAuth.length, totalCandidates);
		// isUsingOAuth는 auth===true인 openai-codex 후보(gpt-6.2-sol 8회 + gpt-6.3-astra 4회 = 12회)만 호출
		assert.equal(run1.calls.isUsingOAuth.length, 12);
	} finally {
		readFileSyncMock.mock.restore();
		readFileAsyncMock.mock.restore();
		globalThis.fetch = prevFetch;
		if (prevHome === undefined) {
			delete process.env.XIEGENT_PRIVATE_DIR;
		} else {
			process.env.XIEGENT_PRIVATE_DIR = prevHome;
		}
	}

	// 모듈 자체가 pi 런타임·파일·네트워크를 import하지 않음을 확인
	const source = fs.readFileSync(
		new URL("../extensions/setup-flow/recommend.ts", import.meta.url),
		"utf8",
	);
	assert.equal(/^\s*import\b/m.test(source), false);
	assert.equal(/\bfetch\s*\(/.test(source), false);
});

