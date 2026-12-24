import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	createLoginCheck,
	recommendRoleModels,
} from "../extensions/setup-flow/recommend.ts";
import {
	buildRoleModelDelta,
	inspectUserRoleTable,
	planRoleModelDelta,
	renderRoleDeltaPreview,
	saveRoleModelDelta,
} from "../extensions/setup-flow/role-delta.ts";
import { loadMergedRoleModelTable } from "../extensions/xiegent-task/role-routing.ts";
import roleModelRecommendExtension, {
	RECOMMEND_MODELS_COMMAND,
	registerRoleModelRecommend,
	runRoleModelRecommendation,
} from "../extensions/role-model-recommend.ts";

function makeShippedTable() {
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
				effort: { rule: "fixed", value: "xhigh" },
			},
			backend: {
				hard: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
				other: ["gpt-6.2-sol", "gemini-4-neon", "claude-sonnet-5-5"],
			},
			reviewer: {
				selection: "company-pair",
				hard: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
				other: ["claude-opus-5-5", "gpt-6.3-astra", "gemini-4-neon"],
			},
			frontend: {
				hard: ["claude-sonnet-5-5", "gemini-4-neon"],
				other: ["claude-sonnet-5-5", "gemini-4-neon"],
			},
			explore: {
				hard: ["gpt-6.1-terra", "deepseek-v4.1-flash-fast"],
				other: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
			},
		},
	};
}

function makeFakeRegistry(entries) {
	return {
		find(provider, modelId) {
			const key = `${provider}/${modelId}`;
			if (!Object.prototype.hasOwnProperty.call(entries, key)) return undefined;
			return { provider, id: modelId, _entry: entries[key] };
		},
		hasConfiguredAuth(model) {
			return Boolean(model?._entry?.auth);
		},
		isUsingOAuth(model) {
			return Boolean(model?._entry?.oauth);
		},
	};
}

test("buildRoleModelDelta: 선택된 후보만 맨 앞으로 옮기고 나머지 순서·기존 사용자 차이를 보존하며 배포본 동일 키는 제거한다", () => {
	const base = makeShippedTable();
	const rec = recommendRoleModels(
		base,
		createLoginCheck(
			makeFakeRegistry({
				"openai-codex/gpt-6.2-sol": { auth: false, oauth: false },
				"openai-codex/gpt-6.3-astra": { auth: false, oauth: false },
				"openai-codex/gpt-6.1-terra": { auth: false, oauth: false },
				"google-ai-ultra/gemini-4-neon": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
				"anthropic/claude-sonnet-5-5": { auth: true },
				"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
			}),
		),
	);
	assert.equal(rec.ok, true);

	const currentDelta = {
		models: {
			"custom-local": {
				company: "local",
				cli: "pi",
				pi: { ref: "local/custom", canEdit: true },
			},
			// 배포본과 완전히 같은 값은 재귀 제거되어야 한다
			"gemini-4-neon": {
				company: "google",
			},
		},
		roles: {
			planner: {
				note: "owner note",
				// 배포본과 같은 effort.value는 제거되어야 한다
				effort: { value: "xhigh" },
			},
			// 배포본과 순서가 같은 배열은 제거되어야 한다
			frontend: {
				other: ["claude-sonnet-5-5", "gemini-4-neon"],
			},
		},
	};

	const delta = buildRoleModelDelta(base, currentDelta, rec);

	assert.deepEqual(delta, {
		models: {
			"custom-local": {
				company: "local",
				cli: "pi",
				pi: { ref: "local/custom", canEdit: true },
			},
		},
		roles: {
			planner: {
				note: "owner note",
				other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
			},
			backend: {
				other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
			},
			explore: {
				hard: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
			},
		},
	});
});

test("buildRoleModelDelta: 선택 없는 수준은 기존 사용자 배열을 대체하지 않되 배포본과 중복된 키는 정리하고, 로그인 복구로 같아지면 빈 차이를 돌려준다", () => {
	const base = makeShippedTable();

	// Case 1: explore는 로그인 없음(선택 없음), planner/backend만 neon 선택
	const partialRec = recommendRoleModels(
		base,
		createLoginCheck(
			makeFakeRegistry({
				"google-ai-ultra/gemini-4-neon": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
				"anthropic/claude-sonnet-5-5": { auth: true },
			}),
		),
	);
	assert.equal(partialRec.ok, true);

	const partialDelta = buildRoleModelDelta(
		base,
		{
			roles: {
				explore: {
					// 배포본과 다른 사용자 배열 -> 선택 없으므로 유지
					hard: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
					// 배포본과 같은 배열 -> 중복 정리로 제거
					other: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
				},
			},
		},
		partialRec,
	);

	assert.deepEqual(partialDelta, {
		roles: {
			planner: {
				other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
			},
			backend: {
				other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
			},
			explore: {
				hard: ["deepseek-v4.1-flash-fast", "gpt-6.1-terra"],
			},
		},
	});

	// Case 2: 모든 첫 후보 로그인 복구 -> 모든 추천 배열이 배포본과 동일 -> 빈 차이 {}
	const recoveredRec = recommendRoleModels(
		base,
		createLoginCheck(
			makeFakeRegistry({
				"openai-codex/gpt-6.2-sol": { auth: true, oauth: true },
				"openai-codex/gpt-6.3-astra": { auth: true, oauth: true },
				"openai-codex/gpt-6.1-terra": { auth: true, oauth: true },
				"google-ai-ultra/gemini-4-neon": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
				"anthropic/claude-sonnet-5-5": { auth: true },
				"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
			}),
		),
	);
	assert.equal(recoveredRec.ok, true);

	const recoveredDelta = buildRoleModelDelta(base, partialDelta, recoveredRec);
	assert.deepEqual(recoveredDelta, {});
});

function withTempDir(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-role-delta-"));
	let result;
	try {
		result = fn(dir);
	} catch (e) {
		fs.rmSync(dir, { recursive: true, force: true });
		throw e;
	}
	if (result && typeof result.finally === "function") {
		return result.finally(() => {
			fs.rmSync(dir, { recursive: true, force: true });
		});
	}
	fs.rmSync(dir, { recursive: true, force: true });
	return result;
}

test("saveRoleModelDelta: 새 파일 배타 생성(UTF-8 2칸+끝개행), 기존 파일 원자 교체, 빈 차이 시 제거하고 loadMergedRoleModelTable이 그대로 읽는다", () => {
	withTempDir((tmpDir) => {
		const base = makeShippedTable();
		const agentDir = path.join(tmpDir, "agent");
		const userFile = path.join(agentDir, "role-model-table.json");

		// 1. 새 파일 배타 생성 (agentDir 아직 없음)
		const firstInspect = inspectUserRoleTable(userFile, base);
		assert.equal(firstInspect.ok, true);
		assert.equal(firstInspect.existed, false);

		const delta1 = {
			roles: {
				planner: {
					other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				},
			},
		};
		const createRes = saveRoleModelDelta(userFile, delta1, firstInspect.snapshot);
		assert.deepEqual(createRes, { ok: true, action: "created" });

		const raw1 = fs.readFileSync(userFile, "utf8");
		assert.equal(raw1, `${JSON.stringify(delta1, null, 2)}\n`);

		// loadMergedRoleModelTable로 다시 읽어 planner.other만 바뀌었는지 단언
		const merged = loadMergedRoleModelTable(
			() => JSON.stringify(base),
			() => fs.readFileSync(userFile, "utf8"),
		);
		assert.equal(merged.ok, true);
		assert.deepEqual(merged.table.roles.planner.other, [
			"gemini-4-neon",
			"gpt-6.2-sol",
			"claude-sonnet-5-5",
		]);
		assert.deepEqual(merged.table.roles.planner.hard, base.roles.planner.hard);
		assert.deepEqual(merged.table.roles.backend.other, base.roles.backend.other);

		// 2. 기존 파일 같은 폴더 임시 파일 원자 교체 + 임시 파일 잔여 없음
		const secondInspect = inspectUserRoleTable(userFile, base);
		assert.equal(secondInspect.ok, true);
		assert.equal(secondInspect.existed, true);

		const delta2 = {
			roles: {
				planner: {
					other: ["claude-sonnet-5-5", "gpt-6.2-sol", "gemini-4-neon"],
				},
			},
		};
		const updateRes = saveRoleModelDelta(userFile, delta2, secondInspect.snapshot);
		assert.deepEqual(updateRes, { ok: true, action: "updated" });
		assert.deepEqual(JSON.parse(fs.readFileSync(userFile, "utf8")), delta2);
		assert.deepEqual(fs.readdirSync(agentDir), ["role-model-table.json"]);

		// 3. 빈 차이 저장 -> 기존 사용자 표만 제거
		const thirdInspect = inspectUserRoleTable(userFile, base);
		assert.equal(thirdInspect.ok, true);
		const removeRes = saveRoleModelDelta(userFile, {}, thirdInspect.snapshot);
		assert.deepEqual(removeRes, { ok: true, action: "removed" });
		assert.equal(fs.existsSync(userFile), false);
	});
});

test("inspectUserRoleTable: 링크·디렉터리·잘못된 JSON·병합 후 version!=1을 모두 거부하고 원본/대상을 건드리지 않는다", () => {
	withTempDir((tmpDir) => {
		const base = makeShippedTable();

		// 1. 디렉터리
		const dirTarget = path.join(tmpDir, "as-dir", "role-model-table.json");
		fs.mkdirSync(dirTarget, { recursive: true });
		const dirRes = inspectUserRoleTable(dirTarget, base);
		assert.equal(dirRes.ok, false);
		assert.equal(dirRes.reason, "not-file");

		// 2. 잘못된 JSON
		const badJsonFile = path.join(tmpDir, "bad-json.json");
		fs.writeFileSync(badJsonFile, "{not valid json", "utf8");
		const badJsonRes = inspectUserRoleTable(badJsonFile, base);
		assert.equal(badJsonRes.ok, false);
		assert.equal(badJsonRes.reason, "invalid-json");

		// 3. JSON 배열(객체 아님)
		const arrFile = path.join(tmpDir, "arr.json");
		fs.writeFileSync(arrFile, "[]", "utf8");
		const arrRes = inspectUserRoleTable(arrFile, base);
		assert.equal(arrRes.ok, false);
		assert.equal(arrRes.reason, "invalid-shape");

		// 4. 병합 후 version !== 1
		const badVerFile = path.join(tmpDir, "bad-ver.json");
		fs.writeFileSync(badVerFile, JSON.stringify({ version: 2 }), "utf8");
		const badVerRes = inspectUserRoleTable(badVerFile, base);
		assert.equal(badVerRes.ok, false);
		assert.equal(badVerRes.reason, "invalid-shape");

		// 5. 병합 후 roles가 객체가 아님
		const badRolesFile = path.join(tmpDir, "bad-roles.json");
		fs.writeFileSync(badRolesFile, JSON.stringify({ roles: null }), "utf8");
		const badRolesRes = inspectUserRoleTable(badRolesFile, base);
		assert.equal(badRolesRes.ok, false);
		assert.equal(badRolesRes.reason, "invalid-shape");

		// 6. 심볼릭 링크(Windows 권한 부족 시 junction으로 검증)
		const realTarget = path.join(tmpDir, "real-target.json");
		fs.writeFileSync(realTarget, JSON.stringify({ roles: {} }), "utf8");
		const linkPath = path.join(tmpDir, "linked-role-model-table.json");
		let createdFileLink = false;
		try {
			fs.symlinkSync(realTarget, linkPath, "file");
			createdFileLink = true;
		} catch (e) {
			if (process.platform === "win32" && e && e.code === "EPERM") {
				const realDir = path.join(tmpDir, "real-dir");
				fs.mkdirSync(realDir);
				fs.symlinkSync(realDir, linkPath, "junction");
			} else {
				throw e;
			}
		}
		const linkRes = inspectUserRoleTable(linkPath, base);
		assert.equal(linkRes.ok, false);
		assert.equal(linkRes.reason, "symlink");
		if (createdFileLink) {
			assert.equal(fs.readFileSync(realTarget, "utf8"), JSON.stringify({ roles: {} }));
		}
	});
});

test("saveRoleModelDelta: 확인 대기 중 파일 변경·생성·삭제·쓰기 오류 시 원본을 보존한다", () => {
	withTempDir((tmpDir) => {
		const base = makeShippedTable();
		const userFile = path.join(tmpDir, "role-model-table.json");

		// Case A: 없던 파일이 확인 대기 중 새로 생김
		const snapMissing = inspectUserRoleTable(userFile, base);
		assert.equal(snapMissing.ok, true);
		fs.writeFileSync(userFile, JSON.stringify({ roles: { planner: { note: "concurrent" } } }), "utf8");
		const racedCreate = saveRoleModelDelta(
			userFile,
			{ roles: { backend: { other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"] } } },
			snapMissing.snapshot,
		);
		assert.deepEqual(racedCreate, { ok: false, reason: "changed" });
		assert.deepEqual(JSON.parse(fs.readFileSync(userFile, "utf8")), {
			roles: { planner: { note: "concurrent" } },
		});

		// Case B: 있던 파일의 내용이 확인 대기 중 바뀜
		const snapExisting = inspectUserRoleTable(userFile, base);
		assert.equal(snapExisting.ok, true);
		fs.writeFileSync(userFile, JSON.stringify({ roles: { planner: { note: "edited-later" } } }), "utf8");
		const racedUpdate = saveRoleModelDelta(
			userFile,
			{ roles: { backend: { other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"] } } },
			snapExisting.snapshot,
		);
		assert.deepEqual(racedUpdate, { ok: false, reason: "changed" });
		assert.deepEqual(JSON.parse(fs.readFileSync(userFile, "utf8")), {
			roles: { planner: { note: "edited-later" } },
		});

		// Case C: 쓰기(renameSync) 오류 시 임시 파일 정리 및 원본 보존
		const snapForErr = inspectUserRoleTable(userFile, base);
		assert.equal(snapForErr.ok, true);
		const errRes = saveRoleModelDelta(
			userFile,
			{ roles: { backend: { other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"] } } },
			snapForErr.snapshot,
			{
				renameSync() {
					throw Object.assign(new Error("simulated disk full"), { code: "ENOSPC" });
				},
			},
		);
		assert.deepEqual(errRes, { ok: false, reason: "write-error" });
		assert.deepEqual(JSON.parse(fs.readFileSync(userFile, "utf8")), {
			roles: { planner: { note: "edited-later" } },
		});
		assert.deepEqual(fs.readdirSync(tmpDir), ["role-model-table.json"]);
	});
});

test("planRoleModelDelta & renderRoleDeltaPreview: 기존 사용자 배열 덮어쓰기 키를 알려주고 경로/권한을 노출하지 않는다", () => {
	const base = makeShippedTable();
	const rec = recommendRoleModels(
		base,
		createLoginCheck(
			makeFakeRegistry({
				"google-ai-ultra/gemini-4-neon": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
				"anthropic/claude-sonnet-5-5": { auth: true },
			}),
		),
	);
	assert.equal(rec.ok, true);

	const currentDelta = {
		roles: {
			planner: {
				other: ["claude-sonnet-5-5", "gpt-6.2-sol", "gemini-4-neon"],
			},
		},
	};
	const plan = planRoleModelDelta(base, currentDelta, rec);
	assert.equal(plan.hasChanges, true);
	assert.equal(plan.overwrittenKeys.includes("roles.planner.other"), true);
	assert.equal(plan.changedPaths.includes("roles.planner.other"), true);
	assert.equal(plan.changedPaths.includes("roles.backend.other"), true);

	const preview = renderRoleDeltaPreview(plan, true);
	assert.match(preview, /roles\.planner\.other/);
	assert.match(preview, /덮어/);
	assert.doesNotMatch(preview, /0600|ino|dev|uid/i);
});

function makeFakeUi(confirmImpl = async () => false) {
	const notifications = [];
	const confirms = [];
	return {
		notifications,
		confirms,
		ui: {
			notify(message, level = "info") {
				notifications.push({ message, level });
			},
			async confirm(title, message) {
				confirms.push({ title, message });
				return confirmImpl(title, message);
			},
		},
	};
}

function makeFakePi() {
	const commands = new Map();
	const sentMessages = [];
	return {
		commands,
		sentMessages,
		pi: {
			registerCommand(name, def) {
				commands.set(name, def);
			},
			sendUserMessage(msg) {
				sentMessages.push(msg);
			},
			sendMessage(msg) {
				sentMessages.push(msg);
			},
		},
	};
}

test("R6.1: 설정 직후와 로그인 변경 뒤 매번 R5 표를 표시하고, 거절·닫기 시 파일과 mtime이 불변이다", async () => {
	await withTempDir(async (tmpDir) => {
		const base = makeShippedTable();
		const agentDir = path.join(tmpDir, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const userFile = path.join(agentDir, "role-model-table.json");

		// 초기 파일 미리 생성해 mtime 고정
		const initialContent = `${JSON.stringify({ roles: { planner: { note: "keep-me" } } }, null, 2)}\n`;
		fs.writeFileSync(userFile, initialContent, "utf8");
		const fixedTime = new Date(Date.now() - 10_000);
		fs.utimesSync(userFile, fixedTime, fixedTime);
		const mtimeBefore = fs.statSync(userFile).mtimeMs;

		const { pi, commands, sentMessages } = makeFakePi();
		const registered = registerRoleModelRecommend(pi, {
			agentDir,
			shippedTable: base,
			env: {},
		});
		assert.equal(registered, true);
		assert.equal(commands.has(RECOMMEND_MODELS_COMMAND), true);
		assert.equal(RECOMMEND_MODELS_COMMAND, "xiegent-recommend-models");

		const cmd = commands.get(RECOMMEND_MODELS_COMMAND);

		// 1차 실행: gemini-4-neon 로그인 -> 거절(false)
		const ui1 = makeFakeUi(async () => false);
		await cmd.handler("", {
			hasUI: true,
			ui: ui1.ui,
			modelRegistry: makeFakeRegistry({
				"google-ai-ultra/gemini-4-neon": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
				"anthropic/claude-sonnet-5-5": { auth: true },
			}),
		});

		assert.equal(sentMessages.length, 0);
		assert.match(ui1.notifications[0].message, /역할 \| 고른 모델 \| 이유 \| 경고/);
		assert.match(ui1.notifications[0].message, /리드 모델 추천 \| google-ai-ultra\/gemini-4-neon \| 로그인 있음/);
		assert.equal(ui1.confirms.length, 1);
		assert.equal(ui1.confirms[0].title, "이 추천을 사용자 역할 표에 저장할까요?");
		assert.equal(fs.readFileSync(userFile, "utf8"), initialContent);
		assert.equal(fs.statSync(userFile).mtimeMs, mtimeBefore);

		// 2차 실행: 로그인 변경(claude-sonnet-5-5만 로그인) -> 닫기(undefined)
		const ui2 = makeFakeUi(async () => undefined);
		await cmd.handler("   ", {
			hasUI: true,
			ui: ui2.ui,
			modelRegistry: makeFakeRegistry({
				"anthropic/claude-sonnet-5-5": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
			}),
		});

		assert.match(ui2.notifications[0].message, /리드 모델 추천 \| anthropic\/claude-sonnet-5-5 \| 로그인 있음/);
		assert.equal(ui2.confirms.length, 1);
		assert.equal(fs.readFileSync(userFile, "utf8"), initialContent);
		assert.equal(fs.statSync(userFile).mtimeMs, mtimeBefore);
	});
});

test("R6.2: 동의 시 해당 역할/수준만 저장하고 다른 사용자 차이·settings를 보존하며, 로그인 복구 재승인 시 키와 빈 사용자 표를 제거한다", async () => {
	await withTempDir(async (tmpDir) => {
		const base = makeShippedTable();
		const agentDir = path.join(tmpDir, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const userFile = path.join(agentDir, "role-model-table.json");
		const settingsFile = path.join(agentDir, "settings.json");

		const settingsRaw = `${JSON.stringify({ defaultThinkingLevel: "high", custom: true }, null, 2)}\n`;
		fs.writeFileSync(settingsFile, settingsRaw, "utf8");
		fs.writeFileSync(
			userFile,
			`${JSON.stringify({ roles: { planner: { note: "custom-note" } } }, null, 2)}\n`,
			"utf8",
		);

		// 1단계: gpt-6.2-sol 미로그인, 나머지 로그인 -> planner/backend만 neon으로 앞당겨짐
		const ui1 = makeFakeUi(async () => true);
		const res1 = await runRoleModelRecommendation(
			{
				hasUI: true,
				ui: ui1.ui,
				modelRegistry: makeFakeRegistry({
					"openai-codex/gpt-6.2-sol": { auth: false, oauth: false },
					"openai-codex/gpt-6.3-astra": { auth: true, oauth: true },
					"openai-codex/gpt-6.1-terra": { auth: true, oauth: true },
					"google-ai-ultra/gemini-4-neon": { auth: true },
					"anthropic/claude-opus-5-5": { auth: true },
					"anthropic/claude-sonnet-5-5": { auth: true },
					"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
				}),
			},
			{ agentDir, shippedTable: base, env: {} },
		);

		assert.equal(res1.saved, true);
		assert.equal(res1.status, "saved");
		assert.ok(ui1.notifications.some((n) => n.message.includes("사용자 역할 표를 저장했습니다")));
		assert.equal(fs.readFileSync(settingsFile, "utf8"), settingsRaw);

		const savedDelta = JSON.parse(fs.readFileSync(userFile, "utf8"));
		assert.deepEqual(savedDelta, {
			roles: {
				planner: {
					note: "custom-note",
					other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
					hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				},
				backend: {
					other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
					hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				},
			},
		});

		// loadMergedRoleModelTable로 새 세션 병합 확인
		const merged = loadMergedRoleModelTable(
			() => JSON.stringify(base),
			() => fs.readFileSync(userFile, "utf8"),
		);
		assert.equal(merged.ok, true);
		assert.deepEqual(merged.table.roles.planner.other, [
			"gemini-4-neon",
			"gpt-6.2-sol",
			"claude-sonnet-5-5",
		]);
		assert.equal(merged.table.roles.planner.note, "custom-note");
		assert.deepEqual(merged.table.roles.frontend.other, base.roles.frontend.other);
		assert.deepEqual(merged.table.roles.explore.hard, base.roles.explore.hard);

		// 2단계: 로그인 복구 -> planner/backend 배열이 배포본과 다시 같아짐 -> 기존 사용자 배열 덮어쓰기/제거 안내 후 note만 남김
		const fullRegistry = makeFakeRegistry({
			"openai-codex/gpt-6.2-sol": { auth: true, oauth: true },
			"openai-codex/gpt-6.3-astra": { auth: true, oauth: true },
			"openai-codex/gpt-6.1-terra": { auth: true, oauth: true },
			"google-ai-ultra/gemini-4-neon": { auth: true },
			"anthropic/claude-opus-5-5": { auth: true },
			"anthropic/claude-sonnet-5-5": { auth: true },
			"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
		});
		const ui2 = makeFakeUi(async () => true);
		const res2 = await runRoleModelRecommendation(
			{ hasUI: true, ui: ui2.ui, modelRegistry: fullRegistry },
			{ agentDir, shippedTable: base, env: {} },
		);
		assert.equal(res2.saved, true);
		assert.match(ui2.confirms[0].message, /roles\.planner\.other/);
		assert.deepEqual(JSON.parse(fs.readFileSync(userFile, "utf8")), {
			roles: { planner: { note: "custom-note" } },
		});

		// 3단계: note 없는 사용자 표에서 로그인 복구 재승인 -> 빈 차이가 되어 사용자 표 파일 제거 (settings는 유지)
		fs.writeFileSync(
			userFile,
			`${JSON.stringify({ roles: { planner: { other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"] } } }, null, 2)}\n`,
			"utf8",
		);
		const ui3 = makeFakeUi(async () => true);
		const res3 = await runRoleModelRecommendation(
			{ hasUI: true, ui: ui3.ui, modelRegistry: fullRegistry },
			{ agentDir, shippedTable: base, env: {} },
		);
		assert.equal(res3.saved, true);
		assert.equal(res3.action, "removed");
		assert.equal(fs.existsSync(userFile), false);
		assert.equal(fs.readFileSync(settingsFile, "utf8"), settingsRaw);
	});
});

test("R6.3: 무선택·비대화형·자식 세션·손상 표·링크·확인 대기 중 변경·무차이 재실행·쓰기 오류를 안전하게 차단한다", async () => {
	await withTempDir(async (tmpDir) => {
		const base = makeShippedTable();
		const neonOnlyRegistry = makeFakeRegistry({
			"google-ai-ultra/gemini-4-neon": { auth: true },
			"anthropic/claude-opus-5-5": { auth: true },
			"anthropic/claude-sonnet-5-5": { auth: true },
		});

		// 1. 무선택(모두 미인증) -> 승인창 없음, '저장할 역할 표 차이가 없습니다'
		const emptyAgentDir = path.join(tmpDir, "empty-agent");
		const uiNoSel = makeFakeUi(async () => true);
		const resNoSel = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiNoSel.ui, modelRegistry: makeFakeRegistry({}) },
			{ agentDir: emptyAgentDir, shippedTable: base, env: {} },
		);
		assert.equal(resNoSel.saved, false);
		assert.equal(resNoSel.status, "no-changes");
		assert.equal(uiNoSel.confirms.length, 0);
		assert.ok(uiNoSel.notifications.some((n) => n.message === "저장할 역할 표 차이가 없습니다"));
		assert.equal(fs.existsSync(path.join(emptyAgentDir, "role-model-table.json")), false);

		// 2. 비대화형(hasUI: false) -> 승인창 없음, 파일 쓰지 않음
		const nonInteractiveDir = path.join(tmpDir, "non-interactive");
		const uiNonInt = makeFakeUi(async () => true);
		const resNonInt = await runRoleModelRecommendation(
			{ hasUI: false, ui: uiNonInt.ui, modelRegistry: neonOnlyRegistry },
			{ agentDir: nonInteractiveDir, shippedTable: base, env: {} },
		);
		assert.equal(resNonInt.saved, false);
		assert.equal(resNonInt.status, "non-interactive");
		assert.equal(uiNonInt.confirms.length, 0);
		assert.equal(fs.existsSync(path.join(nonInteractiveDir, "role-model-table.json")), false);

		// 3. 자식 세션(PI_TASK_DEPTH=1): 확장 미등록 + 직접 호출 시에도 저장 없음
		const childFake = makeFakePi();
		assert.equal(registerRoleModelRecommend(childFake.pi, { env: { PI_TASK_DEPTH: "1" } }), false);
		assert.equal(childFake.commands.size, 0);
		const childDir = path.join(tmpDir, "child-agent");
		const uiChild = makeFakeUi(async () => true);
		const resChild = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiChild.ui, modelRegistry: neonOnlyRegistry },
			{ agentDir: childDir, shippedTable: base, env: { PI_TASK_DEPTH: "1" } },
		);
		assert.equal(resChild.saved, false);
		assert.equal(resChild.status, "child-session");
		assert.equal(uiChild.confirms.length, 0);
		assert.equal(fs.existsSync(path.join(childDir, "role-model-table.json")), false);

		// 4. 손상된 사용자 표 -> 덮지 않고 '역할 표를 저장할 수 없습니다'
		const corruptDir = path.join(tmpDir, "corrupt-agent");
		fs.mkdirSync(corruptDir, { recursive: true });
		const corruptFile = path.join(corruptDir, "role-model-table.json");
		fs.writeFileSync(corruptFile, "{broken", "utf8");
		const uiCorrupt = makeFakeUi(async () => true);
		const resCorrupt = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiCorrupt.ui, modelRegistry: neonOnlyRegistry },
			{ agentDir: corruptDir, shippedTable: base, env: {} },
		);
		assert.equal(resCorrupt.saved, false);
		assert.equal(resCorrupt.status, "invalid-user-table");
		assert.equal(uiCorrupt.confirms.length, 0);
		assert.ok(uiCorrupt.notifications.some((n) => n.message === "역할 표를 저장할 수 없습니다"));
		assert.equal(uiCorrupt.notifications.some((n) => n.message.includes("연결돼")), false, "a broken file is not called a link");
		assert.equal(fs.readFileSync(corruptFile, "utf8"), "{broken");

		// 5. 링크 -> 덮지 않고 '역할 표를 저장할 수 없습니다'
		const linkDir = path.join(tmpDir, "link-agent");
		fs.mkdirSync(linkDir, { recursive: true });
		const targetOutside = path.join(tmpDir, "outside.json");
		fs.writeFileSync(targetOutside, JSON.stringify({ roles: {} }), "utf8");
		const linkFile = path.join(linkDir, "role-model-table.json");
		try {
			fs.symlinkSync(targetOutside, linkFile, "file");
		} catch (e) {
			if (process.platform === "win32" && e && e.code === "EPERM") {
				const outsideDir = path.join(tmpDir, "outside-dir");
				fs.mkdirSync(outsideDir);
				fs.symlinkSync(outsideDir, linkFile, "junction");
			} else {
				throw e;
			}
		}
		const uiLink = makeFakeUi(async () => true);
		const resLink = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiLink.ui, modelRegistry: neonOnlyRegistry },
			{ agentDir: linkDir, shippedTable: base, env: {} },
		);
		assert.equal(resLink.saved, false);
		assert.equal(resLink.status, "invalid-user-table");
		assert.equal(uiLink.confirms.length, 0);
		assert.ok(uiLink.notifications.some((n) => n.message === "역할 표를 저장할 수 없습니다"));
		assert.ok(uiLink.notifications.some((n) => n.message.includes("연결돼") && n.message.includes(fs.realpathSync(linkFile))), "the user is told which file to edit");
		assert.equal(fs.readFileSync(targetOutside, "utf8"), JSON.stringify({ roles: {} }));

		// 6. 확인 대기 중 사용자 표 변경 -> 저장하지 않고 다시 실행 안내
		const raceDir = path.join(tmpDir, "race-agent");
		fs.mkdirSync(raceDir, { recursive: true });
		const raceFile = path.join(raceDir, "role-model-table.json");
		fs.writeFileSync(raceFile, `${JSON.stringify({ roles: { planner: { note: "v1" } } }, null, 2)}\n`, "utf8");
		const uiRace = makeFakeUi(async () => {
			fs.writeFileSync(raceFile, `${JSON.stringify({ roles: { planner: { note: "v2" } } }, null, 2)}\n`, "utf8");
			return true;
		});
		const resRace = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiRace.ui, modelRegistry: neonOnlyRegistry },
			{ agentDir: raceDir, shippedTable: base, env: {} },
		);
		assert.equal(resRace.saved, false);
		assert.equal(resRace.status, "changed-during-confirm");
		assert.ok(uiRace.notifications.some((n) => n.message.includes("다시 실행")));
		assert.deepEqual(JSON.parse(fs.readFileSync(raceFile, "utf8")), {
			roles: { planner: { note: "v2" } },
		});

		// 7. 같은 로그인으로 한 번 더 실행 -> 서식이 달라도 JSON 값 동일하면 추가 쓰기·승인창 없음
		const sameDir = path.join(tmpDir, "same-agent");
		fs.mkdirSync(sameDir, { recursive: true });
		const sameFile = path.join(sameDir, "role-model-table.json");
		const minified = JSON.stringify({
			roles: {
				planner: {
					other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
					hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				},
				backend: {
					other: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
					hard: ["gemini-4-neon", "gpt-6.2-sol", "claude-sonnet-5-5"],
				},
			},
		});
		fs.writeFileSync(sameFile, minified, "utf8");
		const past = new Date(Date.now() - 8_000);
		fs.utimesSync(sameFile, past, past);
		const sameMtime = fs.statSync(sameFile).mtimeMs;

		const uiSame = makeFakeUi(async () => true);
		const resSame = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiSame.ui, modelRegistry: neonOnlyRegistry },
			{ agentDir: sameDir, shippedTable: base, env: {} },
		);
		assert.equal(resSame.saved, false);
		assert.equal(resSame.status, "no-changes");
		assert.equal(uiSame.confirms.length, 0);
		assert.ok(uiSame.notifications.some((n) => n.message === "저장할 역할 표 차이가 없습니다"));
		assert.equal(fs.readFileSync(sameFile, "utf8"), minified);
		assert.equal(fs.statSync(sameFile).mtimeMs, sameMtime);

		// 8. 쓰기 오류(renameSync 실패) -> 확정 성공 표시 없이 오류 표시, 기존 파일 보존
		const errDir = path.join(tmpDir, "write-err-agent");
		fs.mkdirSync(errDir, { recursive: true });
		const errFile = path.join(errDir, "role-model-table.json");
		const errBefore = `${JSON.stringify({ roles: { planner: { note: "keep-on-error" } } }, null, 2)}\n`;
		fs.writeFileSync(errFile, errBefore, "utf8");
		const uiWriteErr = makeFakeUi(async () => true);
		const resWriteErr = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiWriteErr.ui, modelRegistry: neonOnlyRegistry },
			{
				agentDir: errDir,
				shippedTable: base,
				env: {},
				fsOps: {
					renameSync() {
						throw Object.assign(new Error("simulated failure"), { code: "EIO" });
					},
				},
			},
		);
		assert.equal(resWriteErr.saved, false);
		assert.equal(resWriteErr.status, "write-error");
		assert.ok(uiWriteErr.notifications.some((n) => n.message === "역할 표를 저장할 수 없습니다"));
		assert.ok(!uiWriteErr.notifications.some((n) => n.message.includes("저장했습니다")));
		assert.equal(fs.readFileSync(errFile, "utf8"), errBefore);

		// 9. 레지스트리 없음 -> 오류 안내만 표시, 승인창·쓰기 없음
		const noRegDir = path.join(tmpDir, "no-reg-agent");
		const uiNoReg = makeFakeUi(async () => true);
		const resNoReg = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiNoReg.ui, modelRegistry: null },
			{ agentDir: noRegDir, shippedTable: base, env: {} },
		);
		assert.equal(resNoReg.ok, false);
		assert.equal(resNoReg.saved, false);
		assert.equal(uiNoReg.confirms.length, 0);
		assert.ok(uiNoReg.notifications.some((n) => n.message === "모델 추천을 확인할 수 없습니다"));
		assert.equal(fs.existsSync(path.join(noRegDir, "role-model-table.json")), false);

		// 10. PI_CODING_AGENT_DIR 우선 해석 + 인자 있는 호출 거절 + default export 리드/자식 분기
		const envAgentDir = path.join(tmpDir, "env-agent");
		const uiEnv = makeFakeUi(async () => true);
		const resEnv = await runRoleModelRecommendation(
			{ hasUI: true, ui: uiEnv.ui, modelRegistry: neonOnlyRegistry },
			{ shippedTable: base, env: { PI_CODING_AGENT_DIR: envAgentDir } },
		);
		assert.equal(resEnv.saved, true);
		assert.equal(fs.existsSync(path.join(envAgentDir, "role-model-table.json")), true);

		const argPi = makeFakePi();
		registerRoleModelRecommend(argPi.pi, { agentDir: path.join(tmpDir, "arg-agent"), shippedTable: base, env: {} });
		const uiArg = makeFakeUi(async () => true);
		await argPi.commands.get(RECOMMEND_MODELS_COMMAND).handler("--unexpected", {
			hasUI: true,
			ui: uiArg.ui,
			modelRegistry: neonOnlyRegistry,
		});
		assert.equal(uiArg.confirms.length, 0);
		assert.equal(fs.existsSync(path.join(tmpDir, "arg-agent", "role-model-table.json")), false);

		const prevDepth = process.env.PI_TASK_DEPTH;
		try {
			delete process.env.PI_TASK_DEPTH;
			const leadPi = makeFakePi();
			roleModelRecommendExtension(leadPi.pi);
			assert.equal(leadPi.commands.has(RECOMMEND_MODELS_COMMAND), true);

			process.env.PI_TASK_DEPTH = "1";
			const childDefaultPi = makeFakePi();
			roleModelRecommendExtension(childDefaultPi.pi);
			assert.equal(childDefaultPi.commands.size, 0);
		} finally {
			if (prevDepth === undefined) {
				delete process.env.PI_TASK_DEPTH;
			} else {
				process.env.PI_TASK_DEPTH = prevDepth;
			}
		}
	});
});

test("기본 배포 표(config/role-model-table.json)를 읽어 추천 및 저장을 수행한다", async () => {
	await withTempDir(async (tmpDir) => {
		const agentDir = path.join(tmpDir, "shipped-default-agent");
		const ui = makeFakeUi(async () => true);
		const res = await runRoleModelRecommendation(
			{
				hasUI: true,
				ui: ui.ui,
				modelRegistry: makeFakeRegistry({
					"google-ai-ultra/gemini-4-neon": { auth: true },
					"anthropic/claude-opus-5-6": { auth: true },
					"anthropic/claude-sonnet-5-6": { auth: true },
					"anthropic/claude-fable-5-2": { auth: true },
					"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
				}),
			},
			{ agentDir, env: {} },
		);

		assert.equal(res.ok, true);
		assert.equal(res.saved, true);
		assert.equal(res.recommendation.rows.length, 12);
		const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "role-model-table.json"), "utf8"));
		assert.equal(saved.roles.planner.other[0], "gemini-4-neon");
		assert.equal(saved.roles.frontend, undefined);
	});
});
