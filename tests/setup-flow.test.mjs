import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import roleModelRecommendExtension, {
	RECOMMEND_MODELS_COMMAND,
	registerRoleModelRecommend,
} from "../extensions/role-model-recommend.ts";
import {
	createLoginCheck,
	OAUTH_REQUIRED_PROVIDERS,
	recommendRoleModels,
} from "../extensions/setup-flow/recommend.ts";
import {
	LOGIN_CHOICE_AFTER,
	LOGIN_CHOICE_NOW,
	PRIVATE_REPO_CONFIRM_TITLE,
	SETUP_COMMAND,
	sanitizeGitOriginUrl,
	validateGitHubRepoSlug,
} from "../extensions/setup-flow/setup.ts";

async function withTempDir(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "xg-setup-flow-"));
	try {
		return await fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

function makeShippedTable() {
	return {
		version: 1,
		models: {
			"gpt-6.2-sol": {
				company: "openai",
				cli: "codex",
				pi: { ref: "openai-codex/gpt-6.2-sol", canEdit: true },
			},
			"gpt-6.3-astra": {
				company: "openai",
				cli: "codex",
				pi: { ref: "openai-codex/gpt-6.3-astra", canEdit: true },
			},
			"gpt-6.1-terra": {
				company: "openai",
				cli: "codex",
				pi: { ref: "openai-codex/gpt-6.1-terra", canEdit: true },
			},
			"gemini-4-neon": {
				company: "google",
				cli: "pi",
				pi: { ref: "google-ai-ultra/gemini-4-neon", canEdit: true },
			},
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
			"deepseek-v4.1-flash-fast": {
				company: "deepseek",
				cli: "pi",
				pi: { ref: "commandcode/deepseek/deepseek-v4.1-flash-fast", canEdit: true },
			},
		},
		roles: {
			planner: { other: ["gpt-6.2-sol", "gemini-4-neon"], hard: ["gpt-6.3-astra", "claude-opus-5-5"] },
			backend: { other: ["gpt-6.2-sol", "gemini-4-neon"], hard: ["gpt-6.3-astra", "claude-opus-5-5"] },
			reviewer: { other: ["claude-sonnet-5-5", "gpt-6.2-sol"], hard: ["claude-opus-5-5", "gpt-6.3-astra"] },
			frontend: { other: ["gemini-4-neon"], hard: ["claude-opus-5-5"] },
			designer: { other: ["gemini-4-neon"], hard: ["claude-opus-5-5"] },
			qa: { other: ["gemini-4-neon"], hard: ["claude-sonnet-5-5"] },
			verifier: { other: ["claude-sonnet-5-5"], hard: ["claude-opus-5-5"] },
			devops: { other: ["gemini-4-neon"], hard: ["claude-sonnet-5-5"] },
			security: { other: ["claude-opus-5-5"], hard: ["claude-opus-5-5"] },
			explorer: { other: ["deepseek-v4.1-flash-fast"], hard: ["gemini-4-neon"] },
			researcher: { other: ["gemini-4-neon"], hard: ["claude-opus-5-5"] },
			writer: { other: ["claude-fable-5-2"], hard: ["claude-opus-5-5"] },
		},
	};
}

function makeFakeRegistry(map) {
	return {
		find(provider, id) {
			const ref = `${provider}/${id}`;
			const entry = map[ref];
			if (!entry) return undefined;
			return { provider, id, __entry: entry };
		},
		hasConfiguredAuth(model) {
			return Boolean(model?.__entry?.auth);
		},
		isUsingOAuth(model) {
			return Boolean(model?.__entry?.oauth);
		},
	};
}

function makeFakePi() {
	const commands = new Map();
	const handlers = new Map();
	return {
		commands,
		handlers,
		pi: {
			registerCommand(name, def) {
				commands.set(name, def);
			},
			on(event, fn) {
				const list = handlers.get(event) ?? [];
				list.push(fn);
				handlers.set(event, list);
				return () => {};
			},
		},
	};
}

function makeFakeUi({
	trace = [],
	confirmImpl = async () => false,
	inputImpl = async () => undefined,
	selectImpl = async () => LOGIN_CHOICE_NOW,
	customImpl = async (_factory) => ({ confirmed: false, selectedIds: [] }),
} = {}) {
	const notifications = [];
	const confirms = [];
	const inputs = [];
	const selects = [];
	let customCalls = 0;

	return {
		notifications,
		confirms,
		inputs,
		selects,
		get customCalls() {
			return customCalls;
		},
		ui: {
			notify(message, level = "info") {
				notifications.push({ message, level });
				trace.push(`notify:${level}:${message.split("\n")[0]}`);
			},
			async confirm(title, message) {
				confirms.push({ title, message });
				trace.push(`confirm:${title}`);
				return await confirmImpl(title, message);
			},
			async input(title, placeholder) {
				inputs.push({ title, placeholder });
				trace.push(`input:${title}`);
				return await inputImpl(title, placeholder);
			},
			async select(title, options) {
				selects.push({ title, options });
				trace.push(`select:${options.join("|")}`);
				return await selectImpl(title, options);
			},
			async custom(factory) {
				customCalls += 1;
				trace.push("custom:optional-checklist");
				return await customImpl(factory);
			},
		},
	};
}

function makePassCheckJson(homeDir) {
	return JSON.stringify([
		{ id: "node", status: "pass", label: "Node 버전", detail: "v22.19.0" },
		{
			id: "memory-store",
			status: "info",
			label: "메모리 저장소",
			detail: `${path.join(homeDir, ".xiegent", "memory")} 없음 — 첫 실행 때 자동 생성됨`,
		},
	]);
}

test("R7.1: 빈 홈에서 진단 → 비공개 저장소 질문 → gh 복제 → overlay 적용 → 로그인 안내 → R5/R6 승인 → R2 체크리스트 한 번 순서로 실행된다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		const trace = [];
		const execCalls = [];
		const slug = ["sample-owner", "private_env.repo"].join("/");
		const privateDir = path.join(homeDir, ".xiegent", "memory");

		const runner = async (req) => {
			execCalls.push(req);
			if (req.args.includes("--json")) {
				trace.push("exec:diagnostics");
				return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
			}
			if (req.file === "gh" && req.args[0] === "auth" && req.args[1] === "status") {
				trace.push("exec:gh-auth");
				return { ok: true, exitCode: 0, stdout: "Logged in", stderr: "" };
			}
			if (req.file === "gh" && req.args[0] === "repo" && req.args[1] === "clone") {
				trace.push("exec:gh-clone");
				fs.mkdirSync(path.join(req.args[4], "overlay"), { recursive: true });
				return { ok: true, exitCode: 0, stdout: "", stderr: "" };
			}
			if (req.args[0]?.endsWith("portable-env-apply.mjs")) {
				trace.push("exec:overlay-apply");
				return { ok: true, exitCode: 0, stdout: "applied", stderr: "" };
			}
			return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
		};

		const uiState = makeFakeUi({
			trace,
			confirmImpl: async (title) => {
				if (title === PRIVATE_REPO_CONFIRM_TITLE) return true;
				if (title === "이 추천을 사용자 역할 표에 저장할까요?") return true;
				return false;
			},
			inputImpl: async () => slug,
			selectImpl: async () => LOGIN_CHOICE_NOW,
			customImpl: async () => ({ confirmed: true, selectedIds: ["security-review"] }),
		});

		const { pi, commands } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: runner,
		});

		assert.equal(commands.has(SETUP_COMMAND), true);
		assert.equal(commands.has(RECOMMEND_MODELS_COMMAND), true);

		const registry = makeFakeRegistry({
			"openai-codex/gpt-6.2-sol": { auth: false, oauth: false },
			"openai-codex/gpt-6.3-astra": { auth: true, oauth: true },
			"openai-codex/gpt-6.1-terra": { auth: true, oauth: true },
			"google-ai-ultra/gemini-4-neon": { auth: true },
			"anthropic/claude-opus-5-5": { auth: true },
			"anthropic/claude-sonnet-5-5": { auth: true },
			"anthropic/claude-fable-5-2": { auth: true },
			"commandcode/deepseek/deepseek-v4.1-flash-fast": { auth: true },
		});

		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiState.ui,
			modelRegistry: registry,
		});

		// 호출 순서 단언
		const idxDiag = trace.indexOf("exec:diagnostics");
		const idxPrivateConfirm = trace.indexOf(`confirm:${PRIVATE_REPO_CONFIRM_TITLE}`);
		const idxGhClone = trace.indexOf("exec:gh-clone");
		const idxOverlayApply = trace.indexOf("exec:overlay-apply");
		const idxLoginSelect = trace.indexOf(`select:${LOGIN_CHOICE_NOW}|${LOGIN_CHOICE_AFTER}`);
		const idxRoleConfirm = trace.indexOf("confirm:이 추천을 사용자 역할 표에 저장할까요?");
		const idxOptional = trace.indexOf("custom:optional-checklist");

		assert.ok(idxDiag >= 0, "diagnostics ran");
		assert.ok(idxDiag < idxPrivateConfirm, "diagnostics before private confirm");
		assert.ok(idxPrivateConfirm < idxGhClone, "private confirm before gh clone");
		assert.ok(idxGhClone < idxOverlayApply, "gh clone before overlay apply");
		assert.ok(idxOverlayApply < idxLoginSelect, "overlay apply before login select");
		assert.ok(idxLoginSelect < idxRoleConfirm, "login select before R6 role confirm");
		assert.ok(idxRoleConfirm < idxOptional, "R6 role confirm before R2 optional checklist");
		assert.equal(uiState.customCalls, 1, "R2 optional checklist opens exactly once");

		// 실행 인자 배열·고정 cwd·windowsHide·shell:false 단언
		for (const call of execCalls) {
			assert.equal(Array.isArray(call.args), true);
			assert.equal(call.windowsHide, true);
			assert.equal(call.shell, false);
		}
		const checkCall = execCalls[0];
		assert.deepEqual(checkCall.args, [path.join(installRoot, "skills", "xiegent-setup", "check.mjs"), "--json"]);
		assert.equal(checkCall.cwd, installRoot);

		const cloneCall = execCalls.find((c) => c.file === "gh" && c.args[0] === "repo");
		assert.deepEqual(cloneCall.args, ["repo", "clone", "--", slug, privateDir]);
		assert.equal(cloneCall.cwd, homeDir);
		assert.equal(cloneCall.env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(cloneCall.env.GCM_INTERACTIVE, "Never");
		assert.equal(cloneCall.env.GH_PROMPT_DISABLED, "1");

		const applyCall = execCalls.find((c) => c.args[0]?.endsWith("portable-env-apply.mjs"));
		assert.deepEqual(applyCall.args, [path.join(installRoot, "scripts", "portable-env-apply.mjs")]);
		assert.equal(applyCall.cwd, installRoot);
		assert.equal(applyCall.env.XIEGENT_PRIVATE_DIR, privateDir);

		// R6 저장 및 R2 저장 결과 확인
		const savedRoleTable = JSON.parse(fs.readFileSync(path.join(agentDir, "role-model-table.json"), "utf8"));
		assert.deepEqual(savedRoleTable.roles.planner.other, ["gemini-4-neon", "gpt-6.2-sol"]);
		const savedSettings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		assert.equal(savedSettings.skills.length, 1);

		// /login openai-codex 안내 확인
		assert.ok(
			uiState.notifications.some((n) => n.message.includes("/login") && n.message.includes("/login openai-codex")),
			"login notice mentions /login and /login openai-codex",
		);
		// 새 상태 파일이 생성되지 않음 확인
		assert.deepEqual(
			fs.readdirSync(agentDir).sort(),
			["role-model-table.json", "settings.json"],
		);
	});
});

test("R7.1 폴백: gh가 없으면(ENOENT) git clone https로 복제하고 overlay를 적용한다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		const execCalls = [];
		const slug = ["fallback-user", "my-private-env"].join("/");
		const privateDir = path.join(homeDir, ".xiegent", "memory");

		const runner = async (req) => {
			execCalls.push(req);
			if (req.args.includes("--json")) {
				return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
			}
			if (req.file === "gh" && req.args[0] === "auth") {
				return { ok: false, exitCode: null, stdout: "", stderr: "", errorCode: "ENOENT" };
			}
			if (req.file === "git" && req.args[0] === "clone") {
				fs.mkdirSync(req.args[4], { recursive: true });
				return { ok: true, exitCode: 0, stdout: "", stderr: "" };
			}
			if (req.args[0]?.endsWith("portable-env-apply.mjs")) {
				return { ok: true, exitCode: 0, stdout: "", stderr: "" };
			}
			return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
		};

		const uiState = makeFakeUi({
			confirmImpl: async (title) => title === PRIVATE_REPO_CONFIRM_TITLE,
			inputImpl: async () => slug,
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});

		const { pi, commands } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: runner,
		});

		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiState.ui,
			modelRegistry: makeFakeRegistry({}),
		});

		const gitClone = execCalls.find((c) => c.file === "git" && c.args[0] === "clone");
		assert.ok(gitClone, "falls back to git clone when gh is missing");
		assert.deepEqual(gitClone.args, ["clone", "--quiet", "--", `https://github.com/${slug}.git`, privateDir]);
		assert.equal(gitClone.cwd, homeDir);
		assert.equal(gitClone.env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(gitClone.env.GCM_INTERACTIVE, "Never");
		assert.equal(gitClone.env.GH_PROMPT_DISABLED, "1");
		assert.equal(gitClone.windowsHide, true);
		assert.equal(gitClone.shell, false);

		const applyCall = execCalls.find((c) => c.args[0]?.endsWith("portable-env-apply.mjs"));
		assert.ok(applyCall, "runs portable-env-apply after git clone fallback");
		assert.equal(applyCall.cwd, installRoot);
		assert.equal(applyCall.env.XIEGENT_PRIVATE_DIR, privateDir);
	});
});

test("R7.2a: 이미 ~/.xiegent/memory 디렉터리가 있으면 질문·clone·pull·apply 0회이고 자격증명·쿼리·fragment를 제거한 origin과 overlay 유무만 표시한다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		const privateDir = path.join(homeDir, ".xiegent", "memory");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		const fakeSecret = ["sec", "ret", "val", "999"].join("");
		const fakeUser = ["priv", "user"].join("-");
		const dirtyOrigin = ["https://", fakeUser, ":", fakeSecret, "@github.com/org-one/mem-store.git?ref=main#frag"].join("");
		const execCalls = [];

		const runner = async (req) => {
			execCalls.push(req);
			if (req.args.includes("--json")) {
				return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
			}
			if (req.file === "git" && req.args.includes("get-url")) {
				return { ok: true, exitCode: 0, stdout: `${dirtyOrigin}\n`, stderr: "" };
			}
			return { ok: false, exitCode: 1, stdout: "", stderr: "should not run" };
		};

		const uiState = makeFakeUi({
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});

		const { pi, commands } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: runner,
		});

		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiState.ui,
			modelRegistry: makeFakeRegistry({}),
		});

		assert.equal(uiState.confirms.some((c) => c.title === PRIVATE_REPO_CONFIRM_TITLE), false);
		assert.equal(uiState.inputs.length, 0);
		assert.equal(execCalls.some((c) => c.file === "gh"), false);
		assert.equal(execCalls.some((c) => c.args.includes("clone") || c.args.includes("pull")), false);
		assert.equal(execCalls.some((c) => c.args[0]?.endsWith("portable-env-apply.mjs")), false);

		const existingNotice = uiState.notifications.find((n) => n.message.includes("기존 비공개 저장소"));
		assert.ok(existingNotice, "displays existing private repo notice");
		assert.match(existingNotice.message, /https:\/\/github\.com\/org-one\/mem-store\.git/);
		assert.match(existingNotice.message, /overlay 있음/);
		assert.equal(existingNotice.message.includes(fakeSecret), false);
		assert.equal(existingNotice.message.includes(fakeUser), false);
		assert.equal(existingNotice.message.includes("?ref="), false);
		assert.equal(existingNotice.message.includes("#frag"), false);
		assert.equal(uiState.customCalls, 1);

		// overlay 없고 origin도 없는 경우 + SCP-like SSH sanitize 검증
		fs.rmSync(path.join(privateDir, "overlay"), { recursive: true, force: true });
		const uiNoOverlay = makeFakeUi({ selectImpl: async () => LOGIN_CHOICE_NOW });
		const { pi: pi2, commands: cmds2 } = makeFakePi();
		registerRoleModelRecommend(pi2, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async (req) => {
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
				}
				return { ok: false, exitCode: 2, stdout: "", stderr: "No such remote" };
			},
		});
		await cmds2.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiNoOverlay.ui,
			modelRegistry: makeFakeRegistry({}),
		});
		const notice2 = uiNoOverlay.notifications.find((n) => n.message.includes("기존 비공개 저장소"));
		assert.ok(notice2);
		assert.match(notice2.message, /origin: 없음/);
		assert.match(notice2.message, /overlay 없음/);

		assert.equal(
			sanitizeGitOriginUrl(`${fakeUser}:${fakeSecret}@github.com:org-one/mem-store.git?a=1#b`),
			"github.com:org-one/mem-store.git",
		);
	});
});

test("R7.2b: ~/.xiegent/memory가 일반 파일이나 심볼릭 링크이면 clone/pull/apply 0회이고 덮지 않고 경고한 뒤 다음 단계로 간다", async () => {
	await withTempDir(async (tmpDir) => {
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(installRoot, { recursive: true });

		// 1. 일반 파일인 경우
		const homeFile = path.join(tmpDir, "home-file");
		const agentFile = path.join(homeFile, ".pi", "agent");
		const memoryFile = path.join(homeFile, ".xiegent", "memory");
		fs.mkdirSync(agentFile, { recursive: true });
		fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
		fs.writeFileSync(path.join(agentFile, "settings.json"), "{}\n", "utf8");
		fs.writeFileSync(memoryFile, "keep-my-file", "utf8");

		const fileCalls = [];
		const uiFile = makeFakeUi({ selectImpl: async () => LOGIN_CHOICE_NOW });
		const { pi: piFile, commands: cmdsFile } = makeFakePi();
		registerRoleModelRecommend(piFile, {
			homedir: homeFile,
			agentDir: agentFile,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async (req) => {
				fileCalls.push(req);
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeFile), stderr: "" };
				}
				return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
			},
		});
		await cmdsFile.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiFile.ui,
			modelRegistry: makeFakeRegistry({}),
		});
		assert.equal(fs.readFileSync(memoryFile, "utf8"), "keep-my-file");
		assert.equal(fileCalls.length, 1, "only diagnostics ran");
		assert.ok(uiFile.notifications.some((n) => n.level === "warning" && n.message.includes("일반 디렉터리")));
		assert.equal(uiFile.customCalls, 1);

		// 2. 심볼릭 링크인 경우 (fsOps로 이식 가능하게 검증)
		const homeLink = path.join(tmpDir, "home-link");
		const agentLink = path.join(homeLink, ".pi", "agent");
		fs.mkdirSync(agentLink, { recursive: true });
		fs.writeFileSync(path.join(agentLink, "settings.json"), "{}\n", "utf8");

		const linkCalls = [];
		const uiLink = makeFakeUi({ selectImpl: async () => LOGIN_CHOICE_NOW });
		const { pi: piLink, commands: cmdsLink } = makeFakePi();
		registerRoleModelRecommend(piLink, {
			homedir: homeLink,
			agentDir: agentLink,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			setupFsOps: {
				lstatSync: () => ({
					isSymbolicLink: () => true,
					isDirectory: () => false,
				}),
			},
			commandRunner: async (req) => {
				linkCalls.push(req);
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeLink), stderr: "" };
				}
				return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
			},
		});
		await cmdsLink.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiLink.ui,
			modelRegistry: makeFakeRegistry({}),
		});
		assert.equal(linkCalls.length, 1, "only diagnostics ran for symlink");
		assert.ok(uiLink.notifications.some((n) => n.level === "warning" && n.message.includes("일반 디렉터리")));
		assert.equal(uiLink.customCalls, 1);
	});
});

test("R7.2c: 비공개 저장소 없음·취소·gh 미로그인·clone 실패·apply 실패는 남은 폴더를 삭제하지 않고 원문 오류·경로·remote를 숨긴 채 로그인·추천으로 진행한다", async () => {
	await withTempDir(async (tmpDir) => {
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(installRoot, { recursive: true });
		const secretSlug = ["hidden-org", "secret-mem-repo"].join("/");
		const rawErrDetail = ["fatal:", "permission", "denied", "for", ["g", "h", "p", "_xyz123"].join("")].join(" ");

		const cases = [
			{
				name: "없음 선택",
				confirm: false,
				input: secretSlug,
				authOk: true,
				cloneOk: true,
				applyOk: true,
				expectClone: false,
				expectApply: false,
			},
			{
				name: "입력 취소",
				confirm: true,
				input: undefined,
				authOk: true,
				cloneOk: true,
				applyOk: true,
				expectClone: false,
				expectApply: false,
			},
			{
				name: "gh 미로그인",
				confirm: true,
				input: secretSlug,
				authOk: false,
				cloneOk: true,
				applyOk: true,
				expectClone: false,
				expectApply: false,
				expectWarnMatch: /gh auth login/,
			},
			{
				name: "clone 실패 (부분 폴더 보존)",
				confirm: true,
				input: secretSlug,
				authOk: true,
				cloneOk: false,
				applyOk: true,
				createPartialOnCloneFail: true,
				expectClone: true,
				expectApply: false,
				expectWarnMatch: /복제에 실패/,
			},
			{
				name: "apply 실패 (복제 폴더 보존)",
				confirm: true,
				input: secretSlug,
				authOk: true,
				cloneOk: true,
				applyOk: false,
				expectClone: true,
				expectApply: true,
				expectWarnMatch: /overlay 적용에 실패/,
			},
		];

		for (const [idx, c] of cases.entries()) {
			const homeDir = path.join(tmpDir, `case-${idx}`);
			const agentDir = path.join(homeDir, ".pi", "agent");
			const privateDir = path.join(homeDir, ".xiegent", "memory");
			fs.mkdirSync(agentDir, { recursive: true });
			fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

			const execCalls = [];
			const uiState = makeFakeUi({
				confirmImpl: async (title) => (title === PRIVATE_REPO_CONFIRM_TITLE ? c.confirm : false),
				inputImpl: async () => c.input,
				selectImpl: async () => LOGIN_CHOICE_NOW,
			});

			const { pi, commands } = makeFakePi();
			registerRoleModelRecommend(pi, {
				homedir: homeDir,
				agentDir,
				installRoot,
				shippedTable: makeShippedTable(),
				env: {},
				commandRunner: async (req) => {
					execCalls.push(req);
					if (req.args.includes("--json")) {
						return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
					}
					if (req.file === "gh" && req.args[0] === "auth") {
						return { ok: c.authOk, exitCode: c.authOk ? 0 : 1, stdout: "", stderr: rawErrDetail };
					}
					if (req.file === "gh" && req.args[0] === "repo") {
						if (c.cloneOk || c.createPartialOnCloneFail) {
							fs.mkdirSync(privateDir, { recursive: true });
							fs.writeFileSync(path.join(privateDir, "marker.txt"), "keep", "utf8");
						}
						return { ok: c.cloneOk, exitCode: c.cloneOk ? 0 : 128, stdout: "", stderr: rawErrDetail };
					}
					if (req.args[0]?.endsWith("portable-env-apply.mjs")) {
						return { ok: c.applyOk, exitCode: c.applyOk ? 0 : 1, stdout: "", stderr: rawErrDetail };
					}
					return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
				},
			});

			await commands.get(SETUP_COMMAND).handler("", {
				hasUI: true,
				ui: uiState.ui,
				modelRegistry: makeFakeRegistry({}),
			});

			assert.equal(
				execCalls.some((r) => r.file === "gh" && r.args[0] === "repo"),
				c.expectClone,
				`${c.name}: clone expectation`,
			);
			assert.equal(
				execCalls.some((r) => r.args[0]?.endsWith("portable-env-apply.mjs")),
				c.expectApply,
				`${c.name}: apply expectation`,
			);
			assert.equal(uiState.selects.length, 1, `${c.name}: continues to login/recommend`);
			assert.equal(uiState.customCalls, 1, `${c.name}: continues to optional checklist`);

			if (c.createPartialOnCloneFail || (c.expectClone && !c.applyOk)) {
				assert.equal(fs.existsSync(path.join(privateDir, "marker.txt")), true, `${c.name}: must not delete directory`);
			}

			// 원문 오류·비공개 remote·원문 경로가 경고 알림에 노출되지 않음을 단언
			const warnings = uiState.notifications.filter((n) => n.level === "warning");
			if (c.expectWarnMatch) {
				assert.ok(warnings.some((w) => c.expectWarnMatch.test(w.message)), `${c.name}: warning shown`);
			}
			for (const n of warnings) {
				assert.equal(n.message.includes(rawErrDetail), false, `${c.name}: no raw stderr leak`);
				assert.equal(n.message.includes(secretSlug), false, `${c.name}: no private remote leak`);
				assert.equal(n.message.includes(privateDir), false, `${c.name}: no raw path leak`);
			}
		}
	});
});

test("R7.2d & R6 단독 실행: 로그인 후 계속 → /xiegent-recommend-models 재개 시 진단/private 없이 추천→R2 한 번만 열리고, 단독 실행·재실행·세션 종료 후엔 R2가 열리지 않으며, 재개 중 /xiegent-setup 재시작 시 진단부터 시작한다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		let diagCount = 0;
		const { pi, commands, handlers } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async (req) => {
				if (req.args.includes("--json")) {
					diagCount += 1;
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
				}
				return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
			},
		});

		const registry = makeFakeRegistry({
			"google-ai-ultra/gemini-4-neon": { auth: true },
			"anthropic/claude-opus-5-5": { auth: true },
			"anthropic/claude-sonnet-5-5": { auth: true },
		});

		// 1. 단독 /xiegent-recommend-models는 R2 부가 체크리스트를 열지 않음 (R6 첫 SHALL)
		const uiStandalone = makeFakeUi({ confirmImpl: async () => false });
		await commands.get(RECOMMEND_MODELS_COMMAND).handler("", {
			hasUI: true,
			ui: uiStandalone.ui,
			modelRegistry: registry,
		});
		assert.equal(uiStandalone.customCalls, 0, "standalone recommend never opens R2");

		// 2. /xiegent-setup에서 '로그인 후 계속' 선택 -> 4단계 없이 종료
		const uiDefer = makeFakeUi({
			confirmImpl: async () => false,
			selectImpl: async () => LOGIN_CHOICE_AFTER,
		});
		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiDefer.ui,
			modelRegistry: registry,
		});
		assert.equal(diagCount, 1);
		assert.equal(uiDefer.customCalls, 0, "deferred setup does not open R2 yet");
		assert.ok(uiDefer.notifications.some((n) => n.message.includes("/xiegent-recommend-models")));
		// 새 상태 파일 없음 확인
		assert.deepEqual(fs.readdirSync(agentDir), ["settings.json"]);

		// 3. /xiegent-recommend-models 재개 -> 진단·private 재실행 없이 추천 → R2 한 번만 실행
		const resumeTrace = [];
		const uiResume = makeFakeUi({
			trace: resumeTrace,
			confirmImpl: async () => false,
			customImpl: async () => ({ confirmed: false, selectedIds: [] }),
		});
		await commands.get(RECOMMEND_MODELS_COMMAND).handler("", {
			hasUI: true,
			ui: uiResume.ui,
			modelRegistry: registry,
		});
		assert.equal(diagCount, 1, "diagnostics did not re-run on resume");
		assert.equal(uiResume.confirms.some((c) => c.title === PRIVATE_REPO_CONFIRM_TITLE), false);
		assert.equal(uiResume.customCalls, 1, "R2 opens once on resume");
		const idxRoleConfirm = resumeTrace.indexOf("confirm:이 추천을 사용자 역할 표에 저장할까요?");
		const idxOptional = resumeTrace.indexOf("custom:optional-checklist");
		assert.ok(idxRoleConfirm >= 0 && idxRoleConfirm < idxOptional);

		// 4. 재개 소비 뒤 같은 세션에서 다시 /xiegent-recommend-models -> R2 열리지 않음
		const uiAfter = makeFakeUi({ confirmImpl: async () => false });
		await commands.get(RECOMMEND_MODELS_COMMAND).handler("", {
			hasUI: true,
			ui: uiAfter.ui,
			modelRegistry: registry,
		});
		assert.equal(uiAfter.customCalls, 0, "subsequent recommend does not open R2");

		// 5. 재개 상태를 두고 session_shutdown -> 재개 상태 소멸
		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: makeFakeUi({ confirmImpl: async () => false, selectImpl: async () => LOGIN_CHOICE_AFTER }).ui,
			modelRegistry: registry,
		});
		assert.equal(diagCount, 2);
		for (const fn of handlers.get("session_shutdown") ?? []) {
			await fn({}, {});
		}
		const uiPostShutdown = makeFakeUi({ confirmImpl: async () => false });
		await commands.get(RECOMMEND_MODELS_COMMAND).handler("", {
			hasUI: true,
			ui: uiPostShutdown.ui,
			modelRegistry: registry,
		});
		assert.equal(uiPostShutdown.customCalls, 0, "resume state cleared on session_shutdown");

		// 6. 재개 상태를 두고 /xiegent-setup을 다시 시작 -> 이전 상태 폐기하고 진단부터 시작
		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: makeFakeUi({ confirmImpl: async () => false, selectImpl: async () => LOGIN_CHOICE_AFTER }).ui,
			modelRegistry: registry,
		});
		assert.equal(diagCount, 3);
		const uiRestart = makeFakeUi({
			confirmImpl: async () => false,
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});
		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiRestart.ui,
			modelRegistry: registry,
		});
		assert.equal(diagCount, 4, "restarting setup runs diagnostics again");
		assert.equal(uiRestart.customCalls, 1, "restarted setup runs R2 once");
		// 재시작 완료 후 recommend 단독 실행은 여전히 R2 미실행
		const uiFinal = makeFakeUi({ confirmImpl: async () => false });
		await commands.get(RECOMMEND_MODELS_COMMAND).handler("", {
			hasUI: true,
			ui: uiFinal.ui,
			modelRegistry: registry,
		});
		assert.equal(uiFinal.customCalls, 0);
	});
});

test("R7 깨질 입력(계정/저장소 검증): 빈 값·점·URL·절대경로·세 조각·공백·셸 문자를 모두 거절하고 단계를 건너뛴다", async () => {
	const invalidSlugs = [
		"",
		"   ",
		".",
		"..",
		"owner/.",
		"owner/..",
		"./repo",
		"../repo",
		"https://github.com/owner/repo",
		"http://github.com/owner/repo.git",
		"git@github.com:owner/repo.git",
		"/owner/repo",
		path.join(os.tmpdir(), "owner", "repo"),
		"\\owner\\repo",
		"a/b/c",
		"only-owner",
		"-opt/repo",
		"owner/repo;id",
		"owner/$(whoami)",
		"owner/repo name",
		" owner/repo",
		"owner/repo ",
		"owner/repo|cat",
		"owner/repo&&ls",
		"owner/`id`",
		"owner.dot/repo",
		"owner_under/repo",
	];

	for (const bad of invalidSlugs) {
		assert.equal(validateGitHubRepoSlug(bad).ok, false, `must reject: ${JSON.stringify(bad)}`);
	}
	assert.equal(validateGitHubRepoSlug("valid-org/valid_repo.1-2").ok, true);

	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		const execCalls = [];
		const uiState = makeFakeUi({
			confirmImpl: async (title) => title === PRIVATE_REPO_CONFIRM_TITLE,
			inputImpl: async () => "owner/$(id);rm",
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});

		const { pi, commands } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async (req) => {
				execCalls.push(req);
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
				}
				return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
			},
		});

		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiState.ui,
			modelRegistry: makeFakeRegistry({}),
		});

		assert.equal(execCalls.length, 1, "only diagnostics ran; clone/apply 0 times");
		assert.ok(uiState.notifications.some((n) => n.level === "warning" && n.message.includes("유효하지 않은")));
		assert.equal(uiState.selects.length, 1, "continues to step 3");
		assert.equal(uiState.customCalls, 1, "continues to step 4");
	});
});

test("R7 깨질 입력(복제 직전 경합): gh 확인 뒤 복제 직전에 대상이 생기면 덮지 않고 clone/apply 0회로 건너뛴다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		const privateDir = path.join(homeDir, ".xiegent", "memory");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		const execCalls = [];
		const slug = ["race-org", "race-repo"].join("/");
		const uiState = makeFakeUi({
			confirmImpl: async (title) => title === PRIVATE_REPO_CONFIRM_TITLE,
			inputImpl: async () => slug,
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});

		const { pi, commands } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async (req) => {
				execCalls.push(req);
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
				}
				if (req.file === "gh" && req.args[0] === "auth") {
					// 경합 시뮬레이션: auth 확인 직후 대상 경로가 생김
					fs.mkdirSync(privateDir, { recursive: true });
					fs.writeFileSync(path.join(privateDir, "existing.txt"), "do-not-overwrite", "utf8");
					return { ok: true, exitCode: 0, stdout: "ok", stderr: "" };
				}
				return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
			},
		});

		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiState.ui,
			modelRegistry: makeFakeRegistry({}),
		});

		assert.equal(execCalls.some((c) => c.file === "gh" && c.args[0] === "repo"), false);
		assert.equal(execCalls.some((c) => c.args[0]?.endsWith("portable-env-apply.mjs")), false);
		assert.equal(fs.readFileSync(path.join(privateDir, "existing.txt"), "utf8"), "do-not-overwrite");
		assert.ok(uiState.notifications.some((n) => n.level === "warning" && n.message.includes("이미 존재")));
		assert.equal(uiState.customCalls, 1);
	});
});

test("R7 1단계 진단 실패 시 수정 안내를 표시하고 즉시 멈추며, 3단계 창 닫기·저장 거절은 현재 로그인 추천 뒤 4단계로 진행한다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		// 1. 진단 FAIL -> 2~4단계 미실행
		const uiFail = makeFakeUi();
		const { pi: piFail, commands: cmdsFail } = makeFakePi();
		registerRoleModelRecommend(piFail, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async () => ({
				ok: false,
				exitCode: 1,
				stdout: JSON.stringify([
					{
						id: "pi-bin",
						status: "fail",
						label: "pi 실행 파일",
						detail: "PATH에서 찾지 못함",
						fix: "pi를 먼저 설치하세요",
					},
				]),
				stderr: "",
			}),
		});
		await cmdsFail.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiFail.ui,
			modelRegistry: makeFakeRegistry({}),
		});
		assert.ok(uiFail.notifications.some((n) => n.level === "error" && n.message.includes("pi를 먼저 설치하세요")));
		assert.equal(uiFail.confirms.length, 0);
		assert.equal(uiFail.selects.length, 0);
		assert.equal(uiFail.customCalls, 0);

		// 2. 3단계 select 창 닫기(undefined) -> 현재 로그인으로 추천 진행 + 저장 거절 -> 4단계 진행
		const uiDismiss = makeFakeUi({
			confirmImpl: async () => false,
			selectImpl: async () => undefined,
		});
		const { pi: piDismiss, commands: cmdsDismiss } = makeFakePi();
		registerRoleModelRecommend(piDismiss, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async () => ({
				ok: true,
				exitCode: 0,
				stdout: makePassCheckJson(homeDir),
				stderr: "",
			}),
		});
		await cmdsDismiss.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: uiDismiss.ui,
			modelRegistry: makeFakeRegistry({
				"google-ai-ultra/gemini-4-neon": { auth: true },
				"anthropic/claude-opus-5-5": { auth: true },
				"anthropic/claude-sonnet-5-5": { auth: true },
			}),
		});
		assert.ok(uiDismiss.notifications.some((n) => n.message.includes("역할 | 고른 모델 | 이유 | 경고")));
		assert.equal(uiDismiss.customCalls, 1);
		assert.equal(fs.existsSync(path.join(agentDir, "role-model-table.json")), false);
	});
});

test("R7 input 위임 및 가드: 대화형 /skill:xiegent-setup은 handled로 본체를 실행하고, extension 주입·rpc·비대화형·자식·인자 있는 호출은 흐름을 시작하지 않는다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		let runCount = 0;
		const { pi, commands, handlers } = makeFakePi();
		registerRoleModelRecommend(pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async () => {
				runCount += 1;
				return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
			},
		});

		const inputHandler = handlers.get("input")?.[0];
		assert.equal(typeof inputHandler, "function", "input handler registered on lead");

		// 1. 확장 주입(source: "extension") -> 흐름 시작 안 함, continue
		const uiExt = makeFakeUi();
		const resExt = await inputHandler(
			{ text: "/skill:xiegent-setup", source: "extension" },
			{ hasUI: true, ui: uiExt.ui, modelRegistry: makeFakeRegistry({}) },
		);
		assert.deepEqual(resExt, { action: "continue" });
		assert.equal(runCount, 0);
		assert.equal(uiExt.notifications.length, 0);

		// 2. rpc 입력 -> 흐름 시작 안 함, continue
		const resRpc = await inputHandler(
			{ text: "/skill:xiegent-setup", source: "rpc" },
			{ hasUI: true, ui: makeFakeUi().ui, modelRegistry: makeFakeRegistry({}) },
		);
		assert.deepEqual(resRpc, { action: "continue" });
		assert.equal(runCount, 0);

		// 3. 비대화형(hasUI: false, mode: "print") -> 흐름 시작 안 함
		const resNonUi = await inputHandler(
			{ text: "/skill:xiegent-setup", source: "interactive" },
			{ hasUI: false, ui: makeFakeUi().ui, modelRegistry: makeFakeRegistry({}) },
		);
		assert.deepEqual(resNonUi, { action: "continue" });
		assert.equal(runCount, 0);

		await commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			mode: "print",
			ui: makeFakeUi().ui,
			modelRegistry: makeFakeRegistry({}),
		});
		assert.equal(runCount, 0);

		// 4. 다른 스킬이나 일반 메시지 -> continue
		const resOther = await inputHandler(
			{ text: "/skill:xiegent-setup-extra", source: "interactive" },
			{ hasUI: true, ui: makeFakeUi().ui, modelRegistry: makeFakeRegistry({}) },
		);
		assert.deepEqual(resOther, { action: "continue" });
		assert.equal(runCount, 0);

		// 5. 인자 있는 호출 (/xiegent-setup --flag 및 대화형 /skill:xiegent-setup foo) -> 경고 후 흐름 시작 안 함
		const uiArgCmd = makeFakeUi();
		await commands.get(SETUP_COMMAND).handler("--flag", {
			hasUI: true,
			ui: uiArgCmd.ui,
			modelRegistry: makeFakeRegistry({}),
		});
		assert.equal(runCount, 0);
		assert.ok(uiArgCmd.notifications.some((n) => n.level === "warning" && n.message.includes("인자")));

		const uiArgInput = makeFakeUi();
		const resArgInput = await inputHandler(
			{ text: "  /skill:xiegent-setup foo ", source: "interactive" },
			{ hasUI: true, ui: uiArgInput.ui, modelRegistry: makeFakeRegistry({}) },
		);
		assert.deepEqual(resArgInput, { action: "handled" });
		assert.equal(runCount, 0);
		assert.ok(uiArgInput.notifications.some((n) => n.level === "warning" && n.message.includes("인자")));

		// 6. 대화형 리드 TUI에서 직접 입력한 /skill:xiegent-setup -> handled로 같은 본체 실행
		const uiInteractive = makeFakeUi({
			confirmImpl: async () => false,
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});
		const resInteractive = await inputHandler(
			{ text: "  /skill:xiegent-setup  ", source: "interactive" },
			{ hasUI: true, mode: "tui", ui: uiInteractive.ui, modelRegistry: makeFakeRegistry({}) },
		);
		assert.deepEqual(resInteractive, { action: "handled" });
		assert.equal(runCount, 1);
		assert.equal(uiInteractive.customCalls, 1);

		// 7. 자식 세션(PI_TASK_DEPTH=1): 명령·핸들러 모두 미등록
		const childFake = makeFakePi();
		const registered = registerRoleModelRecommend(childFake.pi, { env: { PI_TASK_DEPTH: "1" } });
		assert.equal(registered, false);
		assert.equal(childFake.commands.size, 0);
		assert.equal(childFake.handlers.size, 0);

		const prevDepth = process.env.PI_TASK_DEPTH;
		try {
			process.env.PI_TASK_DEPTH = "1";
			const childDefault = makeFakePi();
			roleModelRecommendExtension(childDefault.pi);
			assert.equal(childDefault.commands.size, 0);
			assert.equal(childDefault.handlers.size, 0);
		} finally {
			if (prevDepth === undefined) delete process.env.PI_TASK_DEPTH;
			else process.env.PI_TASK_DEPTH = prevDepth;
		}
	});
});

test("보안 Notes 1: XIEGENT_ORCA_WORKER=on 리드에서는 명령·핸들러 0개이고, ctx.hasUI false 명령 호출은 흐름 시작·쓰기 0이다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		const settingsPath = path.join(agentDir, "settings.json");
		fs.writeFileSync(settingsPath, "{}\n", "utf8");

		// 양성 대조군: 일반 리드(env: {})에서는 명령 2개·핸들러 2종 등록
		const leadFake = makeFakePi();
		let runCount = 0;
		const leadRegistered = registerRoleModelRecommend(leadFake.pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: {},
			commandRunner: async () => {
				runCount += 1;
				return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
			},
		});
		assert.equal(leadRegistered, true);
		assert.equal(leadFake.commands.size, 2);
		assert.deepEqual([...leadFake.handlers.keys()].sort(), ["input", "session_shutdown", "session_start"]);

		// 깨질 입력 1: XIEGENT_ORCA_WORKER=on인 리드 프로세스(PI_TASK_DEPTH=0) -> 명령·핸들러 0개
		const orcaWorkerFake = makeFakePi();
		const orcaRegistered = registerRoleModelRecommend(orcaWorkerFake.pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: { XIEGENT_ORCA_WORKER: "on" },
		});
		assert.equal(orcaRegistered, false);
		assert.equal(orcaWorkerFake.commands.size, 0);
		assert.equal(orcaWorkerFake.handlers.size, 0);

		// 깨질 입력 2: ctx.hasUI false로 /xiegent-setup 및 /xiegent-recommend-models 명령 호출 -> 흐름 시작 없음, 쓰기 0
		const uiSetupNoUi = makeFakeUi({
			confirmImpl: async () => true,
			selectImpl: async () => LOGIN_CHOICE_NOW,
			customImpl: async () => ({ confirmed: true, selectedIds: ["security-review"] }),
		});
		const registry = makeFakeRegistry({
			"google-ai-ultra/gemini-4-neon": { auth: true },
			"anthropic/claude-opus-5-5": { auth: true },
			"anthropic/claude-sonnet-5-5": { auth: true },
		});
		await leadFake.commands.get(SETUP_COMMAND).handler("", {
			hasUI: false,
			ui: uiSetupNoUi.ui,
			modelRegistry: registry,
		});
		assert.equal(runCount, 0);
		assert.equal(uiSetupNoUi.notifications.length, 0);
		assert.equal(uiSetupNoUi.confirms.length, 0);
		assert.equal(uiSetupNoUi.customCalls, 0);

		const uiRecNoUi = makeFakeUi({ confirmImpl: async () => true });
		await leadFake.commands.get(RECOMMEND_MODELS_COMMAND).handler("", {
			hasUI: false,
			ui: uiRecNoUi.ui,
			modelRegistry: registry,
		});
		assert.equal(uiRecNoUi.notifications.length, 0);
		assert.equal(uiRecNoUi.confirms.length, 0);
		assert.equal(fs.existsSync(path.join(agentDir, "role-model-table.json")), false);
		assert.equal(fs.readFileSync(settingsPath, "utf8"), "{}\n");
	});
});

test("보안 Notes 2: XIEGENT_PRIVATE_DIR이 상대 경로이면 clone·apply 0회로 건너뛰고 안내하며, 절대 경로 clone에는 --와 비대화형 env가 붙는다", async () => {
	await withTempDir(async (tmpDir) => {
		const homeDir = path.join(tmpDir, "home");
		const agentDir = path.join(homeDir, ".pi", "agent");
		const installRoot = path.join(tmpDir, "install-root");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(installRoot, { recursive: true });
		fs.writeFileSync(path.join(agentDir, "settings.json"), "{}\n", "utf8");

		// 깨질 입력 3: XIEGENT_PRIVATE_DIR=상대경로 -> 경고 후 건너뜀, confirm/input/clone/apply 0회
		const relExecCalls = [];
		const relUi = makeFakeUi({
			confirmImpl: async () => true,
			inputImpl: async () => ["sample-owner", "private-repo"].join("/"),
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});
		const relPi = makeFakePi();
		registerRoleModelRecommend(relPi.pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: { XIEGENT_PRIVATE_DIR: "relative/private-dir" },
			commandRunner: async (req) => {
				relExecCalls.push(req);
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
				}
				return { ok: true, exitCode: 0, stdout: "", stderr: "" };
			},
		});

		await relPi.commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: relUi.ui,
			modelRegistry: makeFakeRegistry({}),
		});

		assert.equal(
			relExecCalls.some((c) => c.args.includes("clone") || c.args[0]?.endsWith("portable-env-apply.mjs")),
			false,
			"relative XIEGENT_PRIVATE_DIR must never invoke clone or apply",
		);
		assert.equal(relUi.confirms.filter((c) => c.title === PRIVATE_REPO_CONFIRM_TITLE).length, 0);
		assert.equal(relUi.inputs.length, 0);
		assert.ok(
			relUi.notifications.some((n) => n.level === "warning" && n.message.includes("절대 경로")),
			"warns that privateDir must be an absolute path",
		);
		assert.equal(
			relUi.notifications.some((n) => n.message.includes("relative/private-dir")),
			false,
			"does not leak raw relative path in notification",
		);
		assert.equal(relUi.customCalls, 1, "continues to later setup steps after skipping private repo");

		// 양성 대조군: 절대 경로 XIEGENT_PRIVATE_DIR이면 --와 비대화형 env로 clone·apply 실행
		const absPrivateDir = path.join(homeDir, "custom-abs-private");
		const slug = ["sample-owner", "private-repo"].join("/");
		const absExecCalls = [];
		const absUi = makeFakeUi({
			confirmImpl: async (title) => title === PRIVATE_REPO_CONFIRM_TITLE,
			inputImpl: async () => slug,
			selectImpl: async () => LOGIN_CHOICE_NOW,
		});
		const absPi = makeFakePi();
		registerRoleModelRecommend(absPi.pi, {
			homedir: homeDir,
			agentDir,
			installRoot,
			shippedTable: makeShippedTable(),
			env: { XIEGENT_PRIVATE_DIR: absPrivateDir },
			commandRunner: async (req) => {
				absExecCalls.push(req);
				if (req.args.includes("--json")) {
					return { ok: true, exitCode: 0, stdout: makePassCheckJson(homeDir), stderr: "" };
				}
				if (req.file === "gh" && req.args[0] === "auth") {
					return { ok: true, exitCode: 0, stdout: "Logged in", stderr: "" };
				}
				if (req.file === "gh" && req.args[0] === "repo" && req.args[1] === "clone") {
					fs.mkdirSync(req.args[4], { recursive: true });
					return { ok: true, exitCode: 0, stdout: "", stderr: "" };
				}
				if (req.args[0]?.endsWith("portable-env-apply.mjs")) {
					return { ok: true, exitCode: 0, stdout: "", stderr: "" };
				}
				return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
			},
		});

		await absPi.commands.get(SETUP_COMMAND).handler("", {
			hasUI: true,
			ui: absUi.ui,
			modelRegistry: makeFakeRegistry({}),
		});

		const cloneCall = absExecCalls.find((c) => c.file === "gh" && c.args[0] === "repo");
		assert.ok(cloneCall, "absolute XIEGENT_PRIVATE_DIR invokes clone");
		assert.deepEqual(cloneCall.args, ["repo", "clone", "--", slug, absPrivateDir]);
		assert.equal(cloneCall.env.GIT_TERMINAL_PROMPT, "0");
		assert.equal(cloneCall.env.GCM_INTERACTIVE, "Never");
		assert.equal(cloneCall.env.GH_PROMPT_DISABLED, "1");
		const applyCall = absExecCalls.find((c) => c.args[0]?.endsWith("portable-env-apply.mjs"));
		assert.ok(applyCall, "absolute XIEGENT_PRIVATE_DIR invokes apply");
		assert.equal(applyCall.env.XIEGENT_PRIVATE_DIR, absPrivateDir);
	});
});

test("끝 리뷰 Notes 2: openai-codex 후보에 API 키만 있으면 추천 단계에서 no-subscription으로 건너뛰고 OAuth 공급자 목록을 단일 모듈에서 공유한다", async () => {
	assert.equal(OAUTH_REQUIRED_PROVIDERS.has("openai"), true);
	assert.equal(OAUTH_REQUIRED_PROVIDERS.has("openai-codex"), true);
	assert.equal(OAUTH_REQUIRED_PROVIDERS.has("anthropic"), false);

	const apiKeyOnlyRegistry = makeFakeRegistry({
		"openai-codex/gpt-6.2-sol": { auth: true, oauth: false },
		"openai-codex/gpt-6.3-astra": { auth: true, oauth: false },
		"openai-codex/gpt-6.1-terra": { auth: true, oauth: false },
		"openai/gpt-6.2-sol": { auth: true, oauth: false },
		"google-ai-ultra/gemini-4-neon": { auth: true },
		"anthropic/claude-opus-5-5": { auth: true },
		"anthropic/claude-sonnet-5-5": { auth: true },
	});
	const checkApiOnly = createLoginCheck(apiKeyOnlyRegistry);
	assert.equal(checkApiOnly("openai-codex/gpt-6.2-sol"), "no-subscription");
	assert.equal(checkApiOnly("openai/gpt-6.2-sol"), "no-subscription");

	const recApiOnly = recommendRoleModels(makeShippedTable(), checkApiOnly);
	assert.equal(recApiOnly.ok, true);
	const plannerRow = recApiOnly.rows.find((r) => r.role === "planner");
	assert.equal(plannerRow.other.selected?.id, "gemini-4-neon");
	assert.deepEqual(plannerRow.other.skipped, [{ id: "gpt-6.2-sol", reason: "no-subscription" }]);
	assert.equal(plannerRow.hard.selected?.id, "claude-opus-5-5");
	assert.deepEqual(plannerRow.hard.skipped, [{ id: "gpt-6.3-astra", reason: "no-subscription" }]);

	// 양성 대조군: OAuth 로그인({ auth: true, oauth: true })이면 통과하고 gpt-6.2-sol 선택
	const oauthRegistry = makeFakeRegistry({
		"openai-codex/gpt-6.2-sol": { auth: true, oauth: true },
		"openai-codex/gpt-6.3-astra": { auth: true, oauth: true },
		"google-ai-ultra/gemini-4-neon": { auth: true },
		"anthropic/claude-opus-5-5": { auth: true },
		"anthropic/claude-sonnet-5-5": { auth: true },
	});
	const checkOauth = createLoginCheck(oauthRegistry);
	assert.equal(checkOauth("openai-codex/gpt-6.2-sol"), undefined);
	const recOauth = recommendRoleModels(makeShippedTable(), checkOauth);
	assert.equal(recOauth.ok, true);
	assert.equal(recOauth.rows.find((r) => r.role === "planner").other.selected?.id, "gpt-6.2-sol");
});
