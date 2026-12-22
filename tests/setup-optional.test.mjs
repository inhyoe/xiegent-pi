import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
	OPTIONAL_CHECKLIST_TITLE,
	OPTIONAL_ITEMS,
	applyOptionalSelection,
	inspectUserSettings,
	readManagedOptionalSelection,
	resolveDefaultInstallRoot,
	resolveUserSettingsPath,
	runOptionalChecklist,
	saveUserSettingsAtomic,
} from "../extensions/setup-flow/optional.ts";

function makeTempDir(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-optional-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

function createLinkOrJunction(targetFile, targetDir, linkPath) {
	try {
		fs.symlinkSync(targetFile, linkPath, "file");
	} catch (e) {
		if (process.platform === "win32" && e && e.code === "EPERM") {
			fs.symlinkSync(targetDir, linkPath, "junction");
		} else {
			throw e;
		}
	}
}

test("OPTIONAL_ITEMS: 정확히 10개 항목(스킬 9개 + Telegram 1개)과 impeccable 외부 엔진·핑 안내를 포함한다", () => {
	assert.equal(OPTIONAL_CHECKLIST_TITLE, "부가 스킬을 설치할까요?");
	assert.equal(OPTIONAL_ITEMS.length, 10);

	const ids = OPTIONAL_ITEMS.map((item) => item.id);
	assert.deepEqual(ids, [
		"security-review",
		"investigate-first",
		"improve-codebase-architecture",
		"ui-design/frontend-design",
		"ui-design/better-interface",
		"ui-design/emil-design-eng",
		"ui-design/impeccable",
		"colab-gpu",
		"device-qa",
		"telegram",
	]);

	const impeccable = OPTIONAL_ITEMS.find((item) => item.id === "ui-design/impeccable");
	assert.ok(impeccable);
	assert.match(impeccable.description, /외부 엔진을 내려받아 실행하고 사용 핑을 보냅니다/);
});

test("applyOptionalSelection: 스킬 1개와 Telegram 선택 시 정확한 settings.json 모양을 만들고 다시 읽어낸다", () => {
	const installRoot = ["", "opt", "xiegent-pi"].join("/");
	const initial = { defaultThinkingLevel: "high" };

	const applied = applyOptionalSelection(initial, ["security-review", "telegram"], { installRoot });
	assert.equal(applied.ok, true);
	assert.equal(applied.changed, true);
	assert.deepEqual(applied.nextSettings, {
		defaultThinkingLevel: "high",
		skills: [`${installRoot}/skills/security-review/SKILL.md`],
		packages: [
			{
				source: `${installRoot}/extensions/telegram-skill-menu`,
				extensions: ["+telegram-skill-menu.ts"],
			},
			{
				source: "npm:@llblab/pi-telegram",
				skills: [],
				prompts: [],
				themes: [],
			},
		],
	});

	assert.deepEqual(readManagedOptionalSelection(applied.nextSettings, { installRoot }), [
		"security-review",
		"telegram",
	]);
});

test("applyOptionalSelection: colab-gpu·device-qa를 선택·해제해도 사용자 스킬 항목은 유지된다", () => {
	const installRoot = "/opt/xiegent-pi";
	const userSkill = "/work/my-skill/SKILL.md";

	const on = applyOptionalSelection({ skills: [userSkill] }, ["colab-gpu", "device-qa"], { installRoot });
	assert.equal(on.ok, true);
	assert.deepEqual(on.nextSettings.skills, [
		userSkill,
		`${installRoot}/skills/colab-gpu/SKILL.md`,
		`${installRoot}/skills/device-qa/SKILL.md`,
	]);
	assert.deepEqual(readManagedOptionalSelection(on.nextSettings, { installRoot }), ["colab-gpu", "device-qa"]);

	const off = applyOptionalSelection(on.nextSettings, [], { installRoot });
	assert.equal(off.ok, true);
	assert.deepEqual(off.nextSettings.skills, [userSkill]);
});

test("applyOptionalSelection: Windows 백슬래시 설치 루트를 / 경로로 정규화해 저장한다", () => {
	const winRoot = ["D:", "tools", "xiegent-pi"].join("\\") + "\\";
	const expectedRoot = ["D:", "tools", "xiegent-pi"].join("/");

	const applied = applyOptionalSelection({}, ["ui-design/impeccable", "telegram"], { installRoot: winRoot });
	assert.equal(applied.ok, true);
	assert.equal(applied.changed, true);
	assert.deepEqual(applied.nextSettings.skills, [`${expectedRoot}/skills/ui-design/impeccable/SKILL.md`]);
	assert.deepEqual(applied.nextSettings.packages, [
		{
			source: `${expectedRoot}/extensions/telegram-skill-menu`,
			extensions: ["+telegram-skill-menu.ts"],
		},
		{
			source: "npm:@llblab/pi-telegram",
			skills: [],
			prompts: [],
			themes: [],
		},
	]);
	assert.equal(JSON.stringify(applied.nextSettings).includes("\\"), false);
});

test("applyOptionalSelection: 기존 동등 Telegram source(문자열·버전핀·다른 필터·상대경로)는 재사용하고 중복 추가하지 않으며 해제 시 유지한다", () => {
	const installRoot = ["", "opt", "xiegent-pi"].join("/");
	const agentDir = ["", "opt", "agent"].join("/");
	const existingCustomNpm = {
		source: "npm:@llblab/pi-telegram",
		skills: ["custom-skill"],
	};
	const existingRelativeLocal = {
		source: "../xiegent-pi/extensions/telegram-skill-menu",
		extensions: ["+telegram-skill-menu.ts", "-extra.ts"],
	};
	const initial = {
		packages: ["npm:@example/other", existingCustomNpm, existingRelativeLocal],
	};

	// 두 source 모두 동등 선언이 이미 있으므로 선택해도 중복 추가 없이 불변
	const selected = applyOptionalSelection(initial, ["telegram"], { installRoot, agentDir });
	assert.equal(selected.ok, true);
	assert.equal(selected.changed, false);
	assert.deepEqual(selected.nextSettings, initial);

	// 빈 선택으로 해제해도 사용자 커스텀 선언은 그대로 유지
	const cleared = applyOptionalSelection(initial, [], { installRoot, agentDir });
	assert.equal(cleared.ok, true);
	assert.equal(cleared.changed, false);
	assert.deepEqual(cleared.nextSettings, initial);

	// npm 버전 핀 문자열 하나만 있을 때: npm은 재사용하고 로컬 확장만 관리 객체 추가 → 해제 시 로컬 관리 객체만 제거
	const withVersionPin = {
		packages: ["npm:@llblab/pi-telegram@0.9.1"],
	};
	const addTg = applyOptionalSelection(withVersionPin, ["telegram"], { installRoot, agentDir });
	assert.equal(addTg.ok, true);
	assert.equal(addTg.changed, true);
	assert.deepEqual(addTg.nextSettings.packages, [
		"npm:@llblab/pi-telegram@0.9.1",
		{
			source: `${installRoot}/extensions/telegram-skill-menu`,
			extensions: ["+telegram-skill-menu.ts"],
		},
	]);
	assert.deepEqual(readManagedOptionalSelection(addTg.nextSettings, { installRoot, agentDir }), ["telegram"]);

	const removeTg = applyOptionalSelection(addTg.nextSettings, [], { installRoot, agentDir });
	assert.equal(removeTg.ok, true);
	assert.equal(removeTg.changed, true);
	assert.deepEqual(removeTg.nextSettings, withVersionPin);
});

test("applyOptionalSelection: 사용자가 같은 스킬을 다른 문자열로 넣어 둔 경우와 기타 설정은 선택→해제→재선택 왕복 후에도 그대로다", () => {
	const installRoot = ["", "opt", "xiegent-pi"].join("/");
	const userSkillAlt = `${installRoot}/skills/security-review`;
	const userLocalSkill = ["", "custom", "my-skill", "SKILL.md"].join("/");
	const userPkg = { source: "npm:@example/keep", extensions: ["+a.ts"] };
	const initial = {
		defaultThinkingLevel: "high",
		compaction: { thresholdPercent: 60, reserveTokens: 8192 },
		skills: [userSkillAlt, userLocalSkill],
		packages: [userPkg],
	};

	// 1. 선택
	const step1 = applyOptionalSelection(initial, ["security-review", "investigate-first", "telegram"], {
		installRoot,
	});
	assert.equal(step1.ok, true);
	assert.equal(step1.changed, true);
	assert.deepEqual(step1.nextSettings.skills, [
		userSkillAlt,
		userLocalSkill,
		`${installRoot}/skills/security-review/SKILL.md`,
		`${installRoot}/skills/investigate-first/SKILL.md`,
	]);

	// 2. 해제
	const step2 = applyOptionalSelection(step1.nextSettings, [], { installRoot });
	assert.equal(step2.ok, true);
	assert.equal(step2.changed, true);
	assert.deepEqual(step2.nextSettings, initial);

	// 3. 재선택
	const step3 = applyOptionalSelection(step2.nextSettings, ["security-review", "telegram"], { installRoot });
	assert.equal(step3.ok, true);
	assert.equal(step3.changed, true);
	assert.deepEqual(step3.nextSettings.skills, [
		userSkillAlt,
		userLocalSkill,
		`${installRoot}/skills/security-review/SKILL.md`,
	]);
	assert.deepEqual(step3.nextSettings.packages, [
		userPkg,
		{
			source: `${installRoot}/extensions/telegram-skill-menu`,
			extensions: ["+telegram-skill-menu.ts"],
		},
		{
			source: "npm:@llblab/pi-telegram",
			skills: [],
			prompts: [],
			themes: [],
		},
	]);
	assert.deepEqual(step3.nextSettings.compaction, initial.compaction);
});

test("applyOptionalSelection: an older + entry counts as selected and becomes the plain path in place, even with nothing else changed; other entries stay byte-identical", () => {
	const installRoot = "/opt/xiegent-pi";
	const userBefore = "!**/.agents/skills/**";
	const userAfter = "+/work/other/skills/foo/SKILL.md";
	const otherRoot = "+/elsewhere/xiegent-pi/skills/colab-gpu/SKILL.md";
	const settings = {
		skills: [userBefore, `+${installRoot}/skills/colab-gpu/SKILL.md`, otherRoot, `+${installRoot}/skills/device-qa/SKILL.md`, userAfter],
	};
	const selected = readManagedOptionalSelection(settings, { installRoot });
	assert.deepEqual(selected, ["colab-gpu", "device-qa"]);

	const same = applyOptionalSelection(settings, selected, { installRoot });
	assert.equal(same.changed, true);
	assert.deepEqual(same.nextSettings.skills, [
		userBefore,
		`${installRoot}/skills/colab-gpu/SKILL.md`,
		otherRoot,
		`${installRoot}/skills/device-qa/SKILL.md`,
		userAfter,
	]);
	assert.equal(applyOptionalSelection(same.nextSettings, selected, { installRoot }).changed, false, "the plain form is stable");

	// Deselecting drops the old + entry like a plain one; a + entry of another root is the user's and stays.
	const off = applyOptionalSelection(settings, ["device-qa"], { installRoot });
	assert.deepEqual(off.nextSettings.skills, [userBefore, otherRoot, `${installRoot}/skills/device-qa/SKILL.md`, userAfter]);
	assert.deepEqual(readManagedOptionalSelection({ skills: [otherRoot] }, { installRoot }), []);
});

test("applyOptionalSelection: packages나 skills가 배열이 아니면 오류를 반환한다", () => {
	assert.deepEqual(applyOptionalSelection({ packages: "not-an-array" }, ["telegram"]), {
		ok: false,
		reason: "invalid-packages",
	});
	assert.deepEqual(applyOptionalSelection({ skills: { bad: true } }, ["security-review"]), {
		ok: false,
		reason: "invalid-skills",
	});
});

test("resolveUserSettingsPath: PI_CODING_AGENT_DIR을 우선 사용하고 없으면 homedir/.pi/agent를 쓴다", () => {
	const customAgent = path.join(os.tmpdir(), "custom-agent-dir");
	const fakeHome = path.join(os.tmpdir(), "fake-home-dir");

	assert.equal(
		resolveUserSettingsPath({ env: { PI_CODING_AGENT_DIR: customAgent }, homedir: fakeHome }),
		path.join(customAgent, "settings.json"),
	);
	assert.equal(
		resolveUserSettingsPath({ env: { PI_CODING_AGENT_DIR: "   " }, homedir: fakeHome }),
		path.join(fakeHome, ".pi", "agent", "settings.json"),
	);
});

test("inspectUserSettings: 없음·잘못된 JSON·링크·packages 비배열을 모두 거부하고 원본을 남긴다", (t) => {
	const tmp = makeTempDir(t);

	// 1. 없음
	const missingPath = path.join(tmp, "missing-agent", "settings.json");
	assert.deepEqual(inspectUserSettings(missingPath), { ok: false, reason: "missing" });
	assert.equal(fs.existsSync(missingPath), false);

	// 2. 잘못된 JSON
	const badJsonPath = path.join(tmp, "bad.json");
	const badRaw = "{ invalid json";
	fs.writeFileSync(badJsonPath, badRaw, "utf8");
	assert.deepEqual(inspectUserSettings(badJsonPath), { ok: false, reason: "invalid-json" });
	assert.equal(fs.readFileSync(badJsonPath, "utf8"), badRaw);

	// 3. 심볼릭 링크
	const realTarget = path.join(tmp, "real-settings.json");
	const realDir = path.join(tmp, "real-dir");
	fs.mkdirSync(realDir);
	fs.writeFileSync(realTarget, '{"defaultThinkingLevel":"high"}\n', "utf8");
	const linkPath = path.join(tmp, "linked-settings.json");
	createLinkOrJunction(realTarget, realDir, linkPath);
	assert.deepEqual(inspectUserSettings(linkPath), { ok: false, reason: "symlink" });

	// 4. packages가 배열 아님
	const badPkgPath = path.join(tmp, "bad-pkg.json");
	const badPkgRaw = '{"packages":{"source":"npm:x"}}\n';
	fs.writeFileSync(badPkgPath, badPkgRaw, "utf8");
	assert.deepEqual(inspectUserSettings(badPkgPath), { ok: false, reason: "invalid-packages" });
	assert.equal(fs.readFileSync(badPkgPath, "utf8"), badPkgRaw);
});

test("saveUserSettingsAtomic: 확인 중 내용·유형 변경과 쓰기 실패 시 원본을 유지하고 임시 파일을 정리한다", (t) => {
	const tmp = makeTempDir(t);
	const settingsPath = path.join(tmp, "settings.json");
	const initialRaw = `${JSON.stringify({ defaultThinkingLevel: "high" }, null, 2)}\n`;
	fs.writeFileSync(settingsPath, initialRaw, "utf8");

	const inspected = inspectUserSettings(settingsPath);
	assert.equal(inspected.ok, true);

	// 1. 쓰기(rename) 오류 시 원본 보존 & 임시 파일 없음
	const failRes = saveUserSettingsAtomic(
		settingsPath,
		{ defaultThinkingLevel: "high", skills: ["+/opt/x/skills/security-review/SKILL.md"] },
		inspected.snapshot,
		{
			renameSync() {
				throw new Error("disk full");
			},
		},
	);
	assert.deepEqual(failRes, { ok: false, reason: "write-error" });
	assert.equal(fs.readFileSync(settingsPath, "utf8"), initialRaw);
	assert.deepEqual(fs.readdirSync(tmp), ["settings.json"]);

	// 2. 확인 중 파일 내용 변경 감지 → 저장 거부, 변경된 파일 보존
	const modifiedRaw = `${JSON.stringify({ defaultThinkingLevel: "medium" }, null, 2)}\n`;
	fs.writeFileSync(settingsPath, modifiedRaw, "utf8");
	const changedRes = saveUserSettingsAtomic(
		settingsPath,
		{ defaultThinkingLevel: "high", skills: ["+/opt/x/skills/security-review/SKILL.md"] },
		inspected.snapshot,
	);
	assert.deepEqual(changedRes, { ok: false, reason: "changed" });
	assert.equal(fs.readFileSync(settingsPath, "utf8"), modifiedRaw);

	// 3. 정상 원자 저장 성공
	const inspected2 = inspectUserSettings(settingsPath);
	assert.equal(inspected2.ok, true);
	const nextObj = {
		defaultThinkingLevel: "medium",
		skills: ["+/opt/x/skills/security-review/SKILL.md"],
	};
	const okRes = saveUserSettingsAtomic(settingsPath, nextObj, inspected2.snapshot);
	assert.deepEqual(okRes, { ok: true, action: "updated" });
	assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf8")), nextObj);
	assert.deepEqual(fs.readdirSync(tmp), ["settings.json"]);
});

function makeFakeUiContext(keysToSend, hooks = {}) {
	const notifications = [];
	const renderedFrames = [];
	let customCalls = 0;

	const ctx = {
		hasUI: true,
		ui: {
			notify(message, level) {
				notifications.push({ message, level });
			},
			async custom(factory) {
				customCalls += 1;
				if (hooks.returnValue !== undefined) {
					return hooks.returnValue;
				}
				let resolved = false;
				let finalValue;
				const tui = {
					requestRender() {
						renderedFrames.push(component.render(120));
					},
				};
				const theme = {
					fg(_color, text) {
						return text;
					},
				};
				const keybindings = {
					matches(data, action) {
						if (action === "tui.select.up") return data === "\x1b[A";
						if (action === "tui.select.down") return data === "\x1b[B";
						if (action === "tui.select.confirm") return data === "\r";
						if (action === "tui.select.cancel") return data === "\x1b";
						return false;
					},
				};
				const component = factory(tui, theme, keybindings, (value) => {
					resolved = true;
					finalValue = value;
				});
				renderedFrames.push(component.render(120));
				if (hooks.onOpen) hooks.onOpen(component);
				for (const key of keysToSend) {
					if (resolved) break;
					component.handleInput(key);
				}
				return finalValue;
			},
		},
	};
	return { ctx, notifications, renderedFrames, getCustomCalls: () => customCalls };
}

test("Scenario R2.3: runOptionalChecklist 최초 선택→동일 재확정 무쓰기→Telegram 해제→빈 확정 해제→취소·닫기 불변, 새 상태 파일 없음", async (t) => {
	const tmp = makeTempDir(t);
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "settings.json");
	const installRoot = path.join(tmp, "install-root");
	const normRoot = installRoot.replace(/\\/g, "/");

	const userOtherSkill = `${normRoot}/skills/investigate-first`;
	const userExtraPkg = { source: "npm:@example/user-pkg", extensions: ["+main.ts"] };
	const initialSettings = {
		defaultThinkingLevel: "high",
		skills: [userOtherSkill],
		packages: [userExtraPkg],
	};
	fs.writeFileSync(settingsPath, `${JSON.stringify(initialSettings, null, 2)}\n`, "utf8");

	// 1. 최초 실행: security-review(0) + Telegram(9) 선택 후 Enter
	const run1 = makeFakeUiContext([" ", ...Array(9).fill("\x1b[B"), " ", "\r"]);
	const res1 = await runOptionalChecklist(run1.ctx, { agentDir, installRoot, env: {} });
	assert.equal(res1.ok, true);
	assert.equal(res1.saved, true);
	assert.equal(res1.status, "saved");
	assert.deepEqual(res1.selectedIds, ["security-review", "telegram"]);
	assert.equal(run1.getCustomCalls(), 1);

	// 첫 프레임 검증: 제목, 모두 미체크, impeccable 외부 엔진·핑 문구 표시
	const firstFrame = run1.renderedFrames[0].join("\n");
	assert.match(firstFrame, /부가 스킬을 설치할까요\?/);
	assert.equal(firstFrame.includes("[x]"), false);
	assert.match(firstFrame, /외부 엔진을 내려받아 실행하고 사용 핑을 보냅니다/);

	// settings.json 검증 + 새 상태 파일 없음
	const after1 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	assert.deepEqual(after1.skills, [userOtherSkill, `${normRoot}/skills/security-review/SKILL.md`]);
	assert.deepEqual(after1.packages, [
		userExtraPkg,
		{ source: `${normRoot}/extensions/telegram-skill-menu`, extensions: ["+telegram-skill-menu.ts"] },
		{ source: "npm:@llblab/pi-telegram", skills: [], prompts: [], themes: [] },
	]);
	assert.deepEqual(fs.readdirSync(agentDir), ["settings.json"]);
	assert.ok(run1.notifications.some((n) => n.message.includes("/reload")));

	// 2. 동일 선택 재확정 → 쓰지 않음 (mtimeNs 불변)
	const mtimeBeforeSame = fs.lstatSync(settingsPath, { bigint: true }).mtimeNs;
	const rawBeforeSame = fs.readFileSync(settingsPath, "utf8");
	let renameCalled = false;
	const run2 = makeFakeUiContext(["\r"]);
	const res2 = await runOptionalChecklist(run2.ctx, {
		agentDir,
		installRoot,
		env: {},
		fsOps: {
			renameSync() {
				renameCalled = true;
			},
		},
	});
	assert.equal(res2.ok, true);
	assert.equal(res2.saved, false);
	assert.equal(res2.status, "unchanged");
	assert.equal(renameCalled, false);
	assert.equal(fs.lstatSync(settingsPath, { bigint: true }).mtimeNs, mtimeBeforeSame);
	assert.equal(fs.readFileSync(settingsPath, "utf8"), rawBeforeSame);
	// 초기 프레임에 현재 관리 선택 2개가 체크되어 있어야 함
	const frame2 = run2.renderedFrames[0].join("\n");
	assert.match(frame2, /\[x\].*security-review/);
	assert.match(frame2, /\[x\].*Telegram/);

	// 3. 다시 열어 Telegram만 해제 → 관리 Telegram 선언만 제거, security-review와 사용자 항목 유지
	const run3 = makeFakeUiContext([...Array(9).fill("\x1b[B"), " ", "\r"]);
	const res3 = await runOptionalChecklist(run3.ctx, { agentDir, installRoot, env: {} });
	assert.equal(res3.ok, true);
	assert.equal(res3.saved, true);
	assert.equal(res3.status, "saved");
	assert.deepEqual(res3.selectedIds, ["security-review"]);
	const after3 = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	assert.deepEqual(after3.skills, [userOtherSkill, `${normRoot}/skills/security-review/SKILL.md`]);
	assert.deepEqual(after3.packages, [userExtraPkg]);

	// 4. Esc 취소 및 닫기(undefined) → 파일·mtime 불변
	const mtimeBeforeCancel = fs.lstatSync(settingsPath, { bigint: true }).mtimeNs;
	const rawBeforeCancel = fs.readFileSync(settingsPath, "utf8");
	const runEsc = makeFakeUiContext([" ", "\x1b"]);
	const resEsc = await runOptionalChecklist(runEsc.ctx, { agentDir, installRoot, env: {} });
	assert.equal(resEsc.ok, true);
	assert.equal(resEsc.saved, false);
	assert.equal(resEsc.status, "cancelled");
	assert.equal(fs.lstatSync(settingsPath, { bigint: true }).mtimeNs, mtimeBeforeCancel);
	assert.equal(fs.readFileSync(settingsPath, "utf8"), rawBeforeCancel);

	const runClose = makeFakeUiContext([], { returnValue: undefined });
	const resClose = await runOptionalChecklist(runClose.ctx, { agentDir, installRoot, env: {} });
	assert.equal(resClose.ok, true);
	assert.equal(resClose.saved, false);
	assert.equal(resClose.status, "cancelled");
	assert.equal(fs.lstatSync(settingsPath, { bigint: true }).mtimeNs, mtimeBeforeCancel);

	// 5. 빈 선택 확정(security-review 해제) → 원래 사용자 설정과 완전 일치
	const runClear = makeFakeUiContext([" ", "\r"]);
	const resClear = await runOptionalChecklist(runClear.ctx, { agentDir, installRoot, env: {} });
	assert.equal(resClear.ok, true);
	assert.equal(resClear.saved, true);
	assert.deepEqual(resClear.selectedIds, []);
	assert.deepEqual(JSON.parse(fs.readFileSync(settingsPath, "utf8")), initialSettings);

	// 6. 재선택 왕복(investigate-first + Telegram) → 사용자 원래 항목 그대로
	const runReselect = makeFakeUiContext(["\x1b[B", " ", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", "\x1b[B", " ", "\r"]);
	const resReselect = await runOptionalChecklist(runReselect.ctx, { agentDir, installRoot, env: {} });
	assert.equal(resReselect.ok, true);
	assert.equal(resReselect.saved, true);
	const afterReselect = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	assert.equal(afterReselect.skills[0], userOtherSkill);
	assert.deepEqual(afterReselect.packages[0], userExtraPkg);
	assert.deepEqual(fs.readdirSync(agentDir), ["settings.json"]);
});

test("runOptionalChecklist: settings.json 없음·손상·링크·packages 비배열·확인 중 변경에서 원본을 보존하고 오류를 알린다", async (t) => {
	const tmp = makeTempDir(t);
	const installRoot = path.join(tmp, "install-root");

	// 1. 없음
	const missingAgent = path.join(tmp, "missing-agent");
	const runMissing = makeFakeUiContext([" ", "\r"]);
	const resMissing = await runOptionalChecklist(runMissing.ctx, { agentDir: missingAgent, installRoot, env: {} });
	assert.equal(resMissing.ok, false);
	assert.equal(resMissing.status, "invalid-settings");
	assert.equal(resMissing.reason, "missing");
	assert.equal(runMissing.getCustomCalls(), 0);
	assert.ok(runMissing.notifications.some((n) => n.level === "error"));
	assert.equal(fs.existsSync(path.join(missingAgent, "settings.json")), false);

	// 2. 잘못된 JSON
	const badAgent = path.join(tmp, "bad-agent");
	fs.mkdirSync(badAgent, { recursive: true });
	const badPath = path.join(badAgent, "settings.json");
	fs.writeFileSync(badPath, "{broken", "utf8");
	const runBad = makeFakeUiContext([" ", "\r"]);
	const resBad = await runOptionalChecklist(runBad.ctx, { agentDir: badAgent, installRoot, env: {} });
	assert.equal(resBad.ok, false);
	assert.equal(resBad.status, "invalid-settings");
	assert.equal(resBad.reason, "invalid-json");
	assert.equal(fs.readFileSync(badPath, "utf8"), "{broken");
	assert.ok(runBad.notifications.some((n) => n.level === "error"));

	// 3. 심볼릭 링크
	const linkAgent = path.join(tmp, "link-agent");
	fs.mkdirSync(linkAgent, { recursive: true });
	const outsideFile = path.join(tmp, "outside.json");
	const outsideDir = path.join(tmp, "outside-dir");
	fs.mkdirSync(outsideDir, { recursive: true });
	fs.writeFileSync(outsideFile, '{"defaultThinkingLevel":"high"}\n', "utf8");
	const linkPath = path.join(linkAgent, "settings.json");
	createLinkOrJunction(outsideFile, outsideDir, linkPath);
	const runLink = makeFakeUiContext([" ", "\r"]);
	const resLink = await runOptionalChecklist(runLink.ctx, { agentDir: linkAgent, installRoot, env: {} });
	assert.equal(resLink.ok, false);
	assert.equal(resLink.status, "invalid-settings");
	assert.equal(resLink.reason, "symlink");
	assert.equal(fs.readFileSync(outsideFile, "utf8"), '{"defaultThinkingLevel":"high"}\n');
	assert.ok(runLink.notifications.some((n) => n.level === "error"));

	// 4. packages가 배열 아님
	const nonArrAgent = path.join(tmp, "non-arr-agent");
	fs.mkdirSync(nonArrAgent, { recursive: true });
	const nonArrPath = path.join(nonArrAgent, "settings.json");
	fs.writeFileSync(nonArrPath, '{"packages":"bad"}\n', "utf8");
	const runNonArr = makeFakeUiContext([" ", "\r"]);
	const resNonArr = await runOptionalChecklist(runNonArr.ctx, { agentDir: nonArrAgent, installRoot, env: {} });
	assert.equal(resNonArr.ok, false);
	assert.equal(resNonArr.status, "invalid-settings");
	assert.equal(resNonArr.reason, "invalid-packages");
	assert.equal(fs.readFileSync(nonArrPath, "utf8"), '{"packages":"bad"}\n');
	assert.ok(runNonArr.notifications.some((n) => n.level === "error"));

	// 5. 확인 중 settings.json이 변경됨 → 저장 거부, 변경 내용 보존
	const raceAgent = path.join(tmp, "race-agent");
	fs.mkdirSync(raceAgent, { recursive: true });
	const racePath = path.join(raceAgent, "settings.json");
	fs.writeFileSync(racePath, '{"defaultThinkingLevel":"high"}\n', "utf8");
	const concurrentRaw = '{"defaultThinkingLevel":"low"}\n';
	const runRace = makeFakeUiContext([" ", "\r"], {
		onOpen() {
			fs.writeFileSync(racePath, concurrentRaw, "utf8");
		},
	});
	const resRace = await runOptionalChecklist(runRace.ctx, { agentDir: raceAgent, installRoot, env: {} });
	assert.equal(resRace.ok, false);
	assert.equal(resRace.saved, false);
	assert.equal(resRace.status, "changed-during-prompt");
	assert.equal(fs.readFileSync(racePath, "utf8"), concurrentRaw);
	assert.ok(runRace.notifications.some((n) => n.level === "error"));
});

test("runOptionalChecklist: 비대화형 및 자식 세션에서는 UI를 열지 않고 쓰지 않는다", async (t) => {
	const tmp = makeTempDir(t);
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "settings.json");
	const initialRaw = '{"defaultThinkingLevel":"high"}\n';
	fs.writeFileSync(settingsPath, initialRaw, "utf8");

	const nonInteractive = await runOptionalChecklist({ hasUI: false }, { agentDir, env: {} });
	assert.equal(nonInteractive.ok, true);
	assert.equal(nonInteractive.saved, false);
	assert.equal(nonInteractive.status, "non-interactive");

	const childRun = makeFakeUiContext([" ", "\r"]);
	const childRes = await runOptionalChecklist(childRun.ctx, {
		agentDir,
		env: { PI_TASK_DEPTH: "1" },
	});
	assert.equal(childRes.ok, true);
	assert.equal(childRes.saved, false);
	assert.equal(childRes.status, "child-session");
	assert.equal(childRun.getCustomCalls(), 0);
	assert.equal(fs.readFileSync(settingsPath, "utf8"), initialRaw);
});

test("Scenario R2.3 (보강): 방향키 위/아래 경계·사용자 별도 Telegram 선언 유지·기본 설치 루트 계산", async (t) => {
	// 기본 설치 루트가 이 모듈 기준 repo 루트(extensions/setup-flow/optional.ts의 상위 2단계)이고 백슬래시가 없다
	const defaultRoot = resolveDefaultInstallRoot();
	assert.equal(defaultRoot.includes("\\"), false);
	assert.equal(fs.existsSync(path.join(defaultRoot, "package.json")), true);

	const tmp = makeTempDir(t);
	const agentDir = path.join(tmp, "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "settings.json");
	const installRoot = path.join(tmp, "install-root");
	const normRoot = installRoot.replace(/\\/g, "/");

	const customUserTelegram = { source: "npm:@llblab/pi-telegram", skills: ["my-only-skill"] };
	fs.writeFileSync(
		settingsPath,
		`${JSON.stringify({ packages: [customUserTelegram] }, null, 2)}\n`,
		"utf8",
	);

	// 0에서 위(Up) 눌러도 취소되지 않고 0 유지 → 아래로 10번(경계 clamp) → 위로 1번(8번 device-qa) → 다시 아래로 1번(9번 telegram) → Space → Enter
	const runSelect = makeFakeUiContext([
		"\x1b[A",
		...Array(10).fill("\x1b[B"),
		"\x1b[A",
		"\x1b[B",
		" ",
		"\r",
	]);
	const resSelect = await runOptionalChecklist(runSelect.ctx, { agentDir, installRoot, env: {} });
	assert.equal(resSelect.ok, true);
	assert.equal(resSelect.saved, true);
	assert.deepEqual(resSelect.selectedIds, ["telegram"]);

	// 사용자 custom npm:@llblab/pi-telegram은 재사용되고 로컬 확장 관리 객체만 추가됨
	const afterSelect = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	assert.deepEqual(afterSelect.packages, [
		customUserTelegram,
		{ source: `${normRoot}/extensions/telegram-skill-menu`, extensions: ["+telegram-skill-menu.ts"] },
	]);

	// 다시 열어 Telegram 해제 → 로컬 확장 관리 객체만 제거, 사용자 별도 Telegram 선언 유지
	const runUnselect = makeFakeUiContext([
		...Array(9).fill("\x1b[B"),
		" ",
		"\r",
	]);
	const resUnselect = await runOptionalChecklist(runUnselect.ctx, { agentDir, installRoot, env: {} });
	assert.equal(resUnselect.ok, true);
	assert.equal(resUnselect.saved, true);
	assert.deepEqual(resUnselect.selectedIds, []);
	const afterUnselect = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
	assert.deepEqual(afterUnselect.packages, [customUserTelegram]);
});
