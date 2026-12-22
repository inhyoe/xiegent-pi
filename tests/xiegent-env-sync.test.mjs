import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { tmpDir } from "./tmp.mjs";

const STANDARD_PACKAGES = [
	"npm:pi-example-a",
	"npm:pi-example-b",
	"git:github.com/code-yeongyu/pi-webfetch",
	"npm:pi-ask-user",
	{ source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] },
	"npm:pi-web-access",
	"npm:@narumitw/pi-lsp",
	"npm:pi-ide",
	"git:github.com/example/pi-provider-w",
	"npm:pi-provider-y",
	"npm:@example/pi-provider-x",
	"git:github.com/inhyoe/pi-stereo-view@2aae6fe",
];

const NO_PRIVATE = { XIEGENT_PRIVATE_DIR: tmpDir("envsync-no-private-") };

function fakePi() {
	const handlers = new Map();
	const commands = new Map();
	const tools = new Map();
	return {
		api: {
			on: (event, handler) => {
				const list = handlers.get(event) ?? [];
				list.push(handler);
				handlers.set(event, list);
				return () => {};
			},
			registerTool: (t) => void tools.set(t.name, t),
			registerCommand: (name, def) => void commands.set(name, def),
			registerProvider: () => {},
			registerMessageRenderer: () => {},
			registerFlag: () => {},
			registerShortcut: () => {},
			sendMessage: async () => {},
			sendUserMessage: () => {},
		},
		handlers,
		commands,
		tools,
	};
}

function fakeCtx(extra = {}) {
	const notifications = [];
	return {
		notifications,
		ctx: {
			ui: {
				notify: (msg, level) => void notifications.push({ msg, level }),
			},
			...extra,
		},
	};
}

function setupEnv({ packagesInSettings = STANDARD_PACKAGES, manifest = { minPiVersion: "1.4.0", packages: STANDARD_PACKAGES } } = {}) {
	const repoDir = tmpDir("envsync-repo-");
	const agentDir = tmpDir("envsync-agent-");
	fs.mkdirSync(path.join(repoDir, "config"), { recursive: true });
	if (manifest !== null) {
		fs.writeFileSync(path.join(repoDir, "config", "packages.json"), JSON.stringify(manifest, null, 2));
	}
	if (packagesInSettings !== null) {
		fs.writeFileSync(
			path.join(agentDir, "settings.json"),
			JSON.stringify({ theme: "dark", packages: packagesInSettings }, null, 2),
		);
	}
	return { repoDir, agentDir };
}

test("자식 세션(PI_TASK_DEPTH=1)이면 핸들러와 명령을 등록하지 않고 즉시 반환한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const { repoDir, agentDir } = setupEnv({ packagesInSettings: [] });
	const pi = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.2.0", env: { PI_TASK_DEPTH: "1" } })(pi.api);
	assert.equal(pi.handlers.size, 0);
	assert.equal(pi.commands.size, 0);
});

test("session_start: 모두 일치하고 Pi-Bolt 버전이 충분하면 무음이다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const { repoDir, agentDir } = setupEnv({
		packagesInSettings: ["../../pi-telegram", "..\\..\\xiegent", ...STANDARD_PACKAGES],
	});
	const pi = fakePi();
	envSyncExtension({
		agentDir,
		repoDir,
		piVersion: "1.6.0 (Pi-Bolt 1.3.0, darwin-arm64, JIT off)",
		env: NO_PRIVATE,
	})(pi.api);

	const { ctx, notifications } = fakeCtx();
	const onStart = pi.handlers.get("session_start")?.[0];
	assert.ok(onStart);
	await onStart({ type: "session_start", reason: "startup" }, ctx);
	assert.deepEqual(notifications, []);
});

test("session_start: 누락 패키지·옵션 불일치·pi 구버전이 있으면 한 줄 한국어 알림을 표시하고 /reload 재진입 시 중복 알림하지 않는다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const drifted = STANDARD_PACKAGES.map((p) => (typeof p === "object" ? "npm:context-mode" : p)).filter(
		(p) => p !== "npm:pi-ide",
	);
	const { repoDir, agentDir } = setupEnv({ packagesInSettings: drifted });

	const sharedState = { notifiedKeys: new Set() };
	const sessionManager = { getSessionId: () => "ses-reload-1" };

	const pi1 = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.3.0", env: NO_PRIVATE, state: sharedState })(pi1.api);
	const c1 = fakeCtx({ sessionManager });
	await pi1.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, c1.ctx);

	assert.equal(c1.notifications.length, 1);
	assert.equal(c1.notifications[0].level, "warning");
	assert.match(c1.notifications[0].msg, /^\[xiegent-sync\] /);
	assert.match(c1.notifications[0].msg, /누락 패키지 1개/);
	assert.match(c1.notifications[0].msg, /옵션 불일치 1개/);
	assert.match(c1.notifications[0].msg, /pi 구버전/);
	assert.match(c1.notifications[0].msg, /\/xiegent-sync 로 동기화$/);

	// 같은 팩토리 재호출 + /reload 재진입
	const c2 = fakeCtx({ sessionManager });
	await pi1.handlers.get("session_start")[0]({ type: "session_start", reason: "reload" }, c2.ctx);
	assert.deepEqual(c2.notifications, []);

	// 새 팩토리 인스턴스(/reload로 런타임 교체 시) + 동일 sessionId
	const pi2 = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.3.0", env: NO_PRIVATE, state: sharedState })(pi2.api);
	const c3 = fakeCtx({ sessionManager });
	await pi2.handlers.get("session_start")[0]({ type: "session_start", reason: "reload" }, c3.ctx);
	assert.deepEqual(c3.notifications, []);

	// 다른 세션은 정상적으로 다시 알림 받음 (상태 누수 없음)
	const c4 = fakeCtx({ sessionManager: { getSessionId: () => "ses-new-2" } });
	await pi2.handlers.get("session_start")[0]({ type: "session_start", reason: "new" }, c4.ctx);
	assert.equal(c4.notifications.length, 1);

	// opts.state 주입 없이 기본 전역 상태 경로에서도 동일 sessionId의 /reload 재진입 시 중복 알림하지 않음
	const piA = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.3.0", env: NO_PRIVATE })(piA.api);
	const g1 = fakeCtx({ sessionManager: { getSessionId: () => "ses-global-reload" } });
	await piA.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, g1.ctx);
	assert.equal(g1.notifications.length, 1);

	const piB = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.3.0", env: NO_PRIVATE })(piB.api);
	const g2 = fakeCtx({ sessionManager: { getSessionId: () => "ses-global-reload" } });
	await piB.handlers.get("session_start")[0]({ type: "session_start", reason: "reload" }, g2.ctx);
	assert.deepEqual(g2.notifications, []);
});

test("session_start: 손상된 config/packages.json, settings.json, packages 비배열, 빈 pi --version에도 예외 없이 안전 경고한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);

	// 1. config/packages.json 손상
	const env1 = setupEnv({ manifest: null });
	fs.writeFileSync(path.join(env1.repoDir, "config", "packages.json"), "{ broken");
	const pi1 = fakePi();
	envSyncExtension({ agentDir: env1.agentDir, repoDir: env1.repoDir, piVersion: "1.4.0", env: NO_PRIVATE })(pi1.api);
	const c1 = fakeCtx();
	await pi1.handlers.get("session_start")[0]({ type: "session_start" }, c1.ctx);
	assert.equal(c1.notifications.length, 1);
	assert.equal(c1.notifications[0].level, "warning");

	// 2. settings.json 손상 + pi --version 실패
	const env2 = setupEnv({ packagesInSettings: null });
	fs.writeFileSync(path.join(env2.agentDir, "settings.json"), "{ not-json");
	const pi2 = fakePi();
	envSyncExtension({
		agentDir: env2.agentDir,
		repoDir: env2.repoDir,
		execFile: () => {
			throw new Error("ENOENT");
		},
		env: NO_PRIVATE,
	})(pi2.api);
	const c2 = fakeCtx();
	await pi2.handlers.get("session_start")[0]({ type: "session_start" }, c2.ctx);
	assert.equal(c2.notifications.length, 1);
	assert.equal(c2.notifications[0].level, "warning");

	// 3. settings.json packages 비배열 + 빈 버전 문자열
	const env3 = setupEnv({ packagesInSettings: null });
	fs.writeFileSync(path.join(env3.agentDir, "settings.json"), JSON.stringify({ packages: "not-an-array" }));
	const pi3 = fakePi();
	envSyncExtension({ agentDir: env3.agentDir, repoDir: env3.repoDir, piVersion: "", env: NO_PRIVATE })(pi3.api);
	const c3 = fakeCtx();
	await pi3.handlers.get("session_start")[0]({ type: "session_start" }, c3.ctx);
	assert.equal(c3.notifications.length, 1);
	assert.equal(c3.notifications[0].level, "warning");
});

test("/xiegent-sync --check는 읽기 전용으로 드리프트를 진단하고 execFile install이나 파일 변경을 하지 않는다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const drifted = STANDARD_PACKAGES.filter((p) => p !== "npm:pi-example-b");
	const { repoDir, agentDir } = setupEnv({ packagesInSettings: drifted });
	const before = fs.readFileSync(path.join(agentDir, "settings.json"), "utf8");
	const execCalls = [];
	const pi = fakePi();
	envSyncExtension({
		agentDir,
		repoDir,
		execFile: (bin, args) => {
			execCalls.push([bin, args]);
			return "v1.4.0\n";
		},
		env: NO_PRIVATE,
	})(pi.api);

	const { ctx, notifications } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("--check", ctx);
	assert.deepEqual(execCalls, [["pi", ["--version"]]]);
	assert.equal(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"), before);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].msg, /pi-example-b/);
});

test("/xiegent-sync는 누락·핀 불일치를 shell:false로 설치하고 context-mode 옵션을 백업 후 원자적으로 정렬하며 로컬 패키지를 보존한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const initialPackages = [
		"../../pi-telegram",
		"..\\..\\xiegent",
		"npm:custom-user-pkg",
		"npm:pi-example-a",
		"npm:context-mode", // 옵션 불일치 (문자열)
		"git:github.com/inhyoe/pi-stereo-view@deadbeef", // 핀 불일치
	];
	const { repoDir, agentDir } = setupEnv({ packagesInSettings: initialPackages });
	const execCalls = [];
	const pi = fakePi();
	envSyncExtension({
		agentDir,
		repoDir,
		piVersion: "1.3.5",
		now: () => 1700000000000,
		execFile: (bin, args, execOpts) => {
			execCalls.push({ bin, args, execOpts });
			assert.equal(execOpts.shell, false);
			return "";
		},
		env: NO_PRIVATE,
	})(pi.api);

	const { ctx, notifications } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("", ctx);

	// 1. 누락(9개) + 핀 불일치(1개) = 10번 install 호출, 이미 정상인 pi-example-a·옵션만 다른 context-mode는 재설치 안 함
	const installedSpecs = execCalls.map((c) => c.args);
	assert.equal(installedSpecs.length, 10);
	assert.ok(installedSpecs.every((a) => a[0] === "install"));
	assert.ok(installedSpecs.some((a) => a[1] === "git:github.com/inhyoe/pi-stereo-view@2aae6fe"));
	assert.ok(!installedSpecs.some((a) => a[1] === "npm:pi-example-a"));
	assert.ok(!installedSpecs.some((a) => a[1] === "npm:context-mode"));

	// 2. settings.json.bak.<ts> 백업 생성 및 내용 보존
	const backupPath = path.join(agentDir, "settings.json.bak.1700000000000");
	assert.ok(fs.existsSync(backupPath));
	const backupParsed = JSON.parse(fs.readFileSync(backupPath, "utf8"));
	assert.deepEqual(backupParsed.packages, initialPackages);

	// 3. 갱신된 settings.json에서 context-mode 옵션 정렬 + 기존 사용자 패키지·기타 키 보존
	const updated = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
	assert.equal(updated.theme, "dark");
	assert.ok(updated.packages.includes("../../pi-telegram"));
	assert.ok(updated.packages.includes("..\\..\\xiegent"));
	assert.ok(updated.packages.includes("npm:custom-user-pkg"));
	const cm = updated.packages.find((p) => typeof p === "object" && p?.source === "npm:context-mode");
	assert.deepEqual(cm, { source: "npm:context-mode", extensions: [], skills: ["skills/context-mode"] });

	// 4. 완료 메시지에 /reload, pi-bolt 재시작, pi update --self 안내 포함
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].msg, /\/reload/);
	assert.match(notifications[0].msg, /pi-bolt/);
	assert.match(notifications[0].msg, /pi update --self/);
});

test("/xiegent-sync는 악성 패키지 스펙(옵션 주입·셸 메타문자·경로 순회·NUL)을 허용 목록으로 거부하고 execFile에 전달하지 않는다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const evilSpecs = [
		"--evil",
		"npm:foo;rm -rf /",
		"git:github.com/a/b$(id)",
		"../secret",
		"npm:foo\x00bar",
		"npm:pi-example-b",
	];
	const { repoDir, agentDir } = setupEnv({
		manifest: { minPiVersion: "1.4.0", packages: evilSpecs },
		packagesInSettings: [],
	});
	const execCalls = [];
	const pi = fakePi();
	envSyncExtension({
		agentDir,
		repoDir,
		piVersion: "1.6.0",
		execFile: (_bin, args) => {
			execCalls.push(args);
			return "";
		},
		env: NO_PRIVATE,
	})(pi.api);

	const { ctx, notifications } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("", ctx);

	assert.deepEqual(execCalls, [["install", "npm:pi-example-b"]]);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].msg, /거부/);
});

test("/xiegent-sync는 손상된 settings.json을 덮어쓰지 않고 데이터 손실을 방지한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const { repoDir, agentDir } = setupEnv({ packagesInSettings: null });
	const rawBroken = "{ broken-user-settings";
	fs.writeFileSync(path.join(agentDir, "settings.json"), rawBroken);
	const execCalls = [];
	const pi = fakePi();
	envSyncExtension({
		agentDir,
		repoDir,
		piVersion: "1.6.0",
		execFile: (_bin, args) => {
			execCalls.push(args);
			return "";
		},
		env: NO_PRIVATE,
	})(pi.api);

	const { ctx, notifications } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("", ctx);
	assert.deepEqual(execCalls, []);
	assert.equal(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"), rawBroken);
	assert.equal(notifications[0].level, "error");
});

test("/xiegent-sync --export는 미포함 유효 npm:/git: 후보만 출력하고 상대·절대경로·xiegent·인증 정보를 제외한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const { repoDir, agentDir } = setupEnv({
		packagesInSettings: [
			...STANDARD_PACKAGES,
			"./local-plugin",
			"../../pi-telegram",
			"..\\..\\xiegent",
			"/abs/path/pkg",
			"C:\\abs\\win-pkg",
			"npm:xiegent",
			"git:github.com/example/xiegent",
			"git:https://user:secret@github.com/org/private",
			"npm:ghp_1234567890abcdef",
			"npm:pi-extra-tool",
			{ source: "npm:@org/helper-auth-tool", extensions: [] },
			"git:github.com/example/pi-awesome@v2",
		],
	});
	const pi = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.6.0", env: NO_PRIVATE })(pi.api);

	const { ctx, notifications } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("--export", ctx);
	assert.equal(notifications.length, 1);
	const out = notifications[0].msg;
	assert.match(out, /npm:pi-extra-tool/);
	assert.match(out, /npm:@org\/helper-auth-tool/);
	assert.match(out, /git:github\.com\/example\/pi-awesome@v2/);
	assert.doesNotMatch(out, /pi-telegram/);
	assert.doesNotMatch(out, /npm:xiegent|example\/xiegent|\.\.\\?\.\.\\?xiegent/);
	assert.doesNotMatch(out, /local-plugin/);
	assert.doesNotMatch(out, /\/abs\/path/);
	assert.doesNotMatch(out, /win-pkg/);
	assert.doesNotMatch(out, /secret/);
	assert.doesNotMatch(out, /ghp_/);
	assert.doesNotMatch(out, /pi-example-b/);
});

test("extensions/xiegent-ux/index.ts 그룹이 env-sync를 포함해 로드한다", async () => {
	const uxGroup = await import(new URL("../extensions/xiegent-ux/index.ts", import.meta.url).href);
	const prevDepth = process.env.PI_TASK_DEPTH;
	delete process.env.PI_TASK_DEPTH;
	try {
		const pi = fakePi();
		await uxGroup.default(pi.api);
		assert.ok(pi.commands.has("xiegent-sync"), "xiegent-ux 그룹이 xiegent-sync 명령을 등록해야 함");
	} finally {
		if (prevDepth !== undefined) process.env.PI_TASK_DEPTH = prevDepth;
	}
});

test("session_start: a lock pin counts only where this machine takes it, not for an id the overlay skips on this OS or removes", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const { repoDir, agentDir } = setupEnv({
		manifest: { minPiVersion: "1.4.0", packages: ["npm:pi-example-a", "npm:pi-example-b", "npm:pi-ask-user"] },
		packagesInSettings: ["npm:pi-example-a", "npm:pi-example-b@1.0.0"],
	});
	const privateDir = tmpDir("envsync-overlay-");
	const otherOs = process.platform === "win32" ? "linux" : "win32";
	fs.mkdirSync(path.join(privateDir, "overlay"), { recursive: true });
	fs.writeFileSync(
		path.join(privateDir, "overlay", "settings.overlay.json"),
		JSON.stringify({ packages: [{ source: "npm:pi-example-a", when: { os: [otherOs] } }, "-npm:pi-ask-user"] }),
	);
	fs.writeFileSync(
		path.join(privateDir, "overlay", "env-lock.json"),
		JSON.stringify({
			schemaVersion: 1,
			packages: { "npm:pi-example-a": { version: "9.0.0" }, "npm:pi-example-b": { version: "2.0.0" }, "npm:pi-ask-user": { version: "3.0.0" } },
		}),
	);
	const pi = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.6.0", env: { XIEGENT_PRIVATE_DIR: privateDir }, state: { notifiedKeys: new Set() } })(pi.api);
	const { ctx, notifications } = fakeCtx();
	await pi.handlers.get("session_start")[0]({ type: "session_start", reason: "startup" }, ctx);
	assert.equal(notifications.length, 1);
	assert.match(notifications[0].msg, /핀 불일치 1개\(pi-example-b\)/, "the lock pin of a package this machine takes still counts");
	assert.doesNotMatch(notifications[0].msg, /pi-example-a|pi-ask-user|누락/);
});

test("session_start: execFile 오류 메시지에 개행이 있어도 한 줄 알림으로 정규화한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const { repoDir, agentDir } = setupEnv();
	const pi = fakePi();
	envSyncExtension({
		agentDir,
		repoDir,
		execFile: () => {
			throw new Error("line1\nline2\r\nline3");
		},
		env: NO_PRIVATE,
	})(pi.api);
	const { ctx, notifications } = fakeCtx();
	await pi.handlers.get("session_start")[0]({ type: "session_start" }, ctx);
	assert.equal(notifications.length, 1);
	assert.doesNotMatch(notifications[0].msg, /[\r\n]/);
});

test("/xiegent-sync: 사용자가 직접 고정한 context-mode 버전 핀은 옵션 정렬 시 덮어쓰지 않고 보존한다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const customPackages = STANDARD_PACKAGES.map((p) =>
		typeof p === "object" && p.source === "npm:context-mode"
			? { source: "npm:context-mode@1.2.3", extensions: [], skills: ["skills/context-mode"] }
			: p,
	);
	const { repoDir, agentDir } = setupEnv({ packagesInSettings: customPackages });
	const pi = fakePi();
	envSyncExtension({ agentDir, repoDir, piVersion: "1.6.0", env: NO_PRIVATE })(pi.api);

	const { ctx: startCtx, notifications: startNotifs } = fakeCtx();
	await pi.handlers.get("session_start")[0]({ type: "session_start" }, startCtx);
	assert.deepEqual(startNotifs, []);

	const { ctx: cmdCtx, notifications: cmdNotifs } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("", cmdCtx);
	assert.equal(cmdNotifs.length, 1);
	assert.match(cmdNotifs[0].msg, /이미 동기화됨/);
	const saved = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
	const cm = saved.packages.find((p) => typeof p === "object" && String(p.source).startsWith("npm:context-mode"));
	assert.equal(cm.source, "npm:context-mode@1.2.3");
});

test("실제 PATH 기반 pi 실행(Windows cmd-shim .cmd 포함): execFile 미주입 경로에서 --version과 install이 동작하고, session_start는 기다리게 하지 않으며 --version은 프로세스당 한 번이다", async () => {
	const { envSyncExtension } = await import(new URL("../extensions/xiegent-ux/env-sync/index.ts", import.meta.url).href);
	const nmDir = tmpDir("envsync-shim-");
	const binDir = path.join(nmDir, "node_modules", ".bin");
	const cliDir = path.join(nmDir, "node_modules", "@fake", "pi");
	const logFile = path.join(nmDir, "calls.log");
	const versionLog = path.join(nmDir, "version.log");
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(cliDir, { recursive: true });

	const cliJs = path.join(cliDir, "cli.js");
	fs.writeFileSync(
		cliJs,
		[
			'const fs = require("node:fs");',
			'const args = process.argv.slice(2);',
			`if (args[0] === "--version") { fs.appendFileSync(${JSON.stringify(versionLog)}, "v\\n"); console.log("1.5.0"); process.exit(0); }`,
			`fs.appendFileSync(${JSON.stringify(logFile)}, args.join(" ") + "\\n");`,
			"",
		].join("\n"),
	);

	let piEnvName = "pi";
	if (process.platform === "win32") {
		piEnvName = "pi.cmd";
		fs.writeFileSync(
			path.join(binDir, "pi.cmd"),
			'@ECHO off\r\n"%_prog%"  "%dp0%\\..\\@fake\\pi\\cli.js" %*\r\n',
		);
	} else {
		const sh = path.join(binDir, "pi");
		fs.writeFileSync(sh, `#!/usr/bin/env bash\nexec "${process.execPath}" "${cliJs}" "$@"\n`, { mode: 0o755 });
	}

	const { repoDir, agentDir } = setupEnv({
		packagesInSettings: STANDARD_PACKAGES.filter((p) => p !== "npm:pi-ide"),
	});
	const pi = fakePi();
	const state = { notifiedKeys: new Set() };
	envSyncExtension({
		agentDir,
		repoDir,
		env: {
			...NO_PRIVATE,
			PI: piEnvName,
			PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
			PATHEXT: ".CMD;.EXE;.BAT",
		},
		state,
	})(pi.api);

	const start = pi.handlers.get("session_start")[0];
	const { ctx: startCtx, notifications: startNotifs } = fakeCtx({ sessionManager: { getSessionId: () => "ses-path-1" } });
	assert.equal(start({ type: "session_start", reason: "startup" }, startCtx), undefined, "the session start does not wait for pi --version");
	await state.pending;
	assert.equal(startNotifs.length, 1);
	assert.doesNotMatch(startNotifs[0].msg, /pi 버전 확인 불가|pi 구버전/);
	assert.match(startNotifs[0].msg, /누락 패키지 1개/);

	// /new: the new session id gets its own notice, from the first pi --version of this process.
	const { ctx: newCtx, notifications: newNotifs } = fakeCtx({ sessionManager: { getSessionId: () => "ses-path-2" } });
	assert.equal(start({ type: "session_start", reason: "new" }, newCtx), undefined, "/new does not wait for pi --version");
	await state.pending;
	assert.equal(newNotifs.length, 1);
	assert.match(newNotifs[0].msg, /누락 패키지 1개/);
	assert.equal(fs.readFileSync(versionLog, "utf8"), "v\n", "pi --version runs once per process");

	const { ctx: syncCtx, notifications: syncNotifs } = fakeCtx();
	await pi.commands.get("xiegent-sync").handler("", syncCtx);
	assert.equal(syncNotifs.length, 1);
	assert.match(syncNotifs[0].msg, /설치\/갱신 1개/);
	assert.equal(fs.readFileSync(logFile, "utf8").trim(), "install npm:pi-ide");
});

test("English env sync: startup, check, export and apply preserve command/evidence and data guards", async () => {
	const { envSyncExtension } = await import("../extensions/xiegent-ux/env-sync/index.ts");
	const { repoDir, agentDir } = setupEnv({
		packagesInSettings: ["npm:local-only", "npm:context-mode", "npm:pinned@1"],
		manifest: { minPiVersion: "1.6.0", packages: ["npm:pinned@2", "npm:missing", { source: "npm:context-mode", extensions: [] }] },
	});
	const file = path.join(agentDir, "settings.json");
	const before = fs.readFileSync(file, "utf8");
	const pref = path.join(agentDir, "xiegent-ui.json");
	fs.writeFileSync(pref, JSON.stringify({ version: 1, language: "en" }));
	const { startUiSession } = await import("../extensions/shared/ui-language.ts");
	startUiSession(agentDir, "sync-en", false);
	const calls = [];
	const pi = fakePi();
	envSyncExtension({
		agentDir, repoDir, piVersion: "1.5.0", env: NO_PRIVATE, now: () => 123,
		execFile: async (_bin, args, { shell }) => {
			calls.push([args, shell]);
			return args[1] === "npm:missing" ? { status: 4, stderr: "외부 {count} $&" } : "";
		},
	})(pi.api);
	const { ctx, notifications } = fakeCtx();
	const start = pi.handlers.get("session_start")[0];
	await start({ reason: "startup" }, ctx);
	await start({ reason: "reload" }, ctx);
	assert.equal(notifications.length, 1);
	assert.equal(notifications[0].level, "warning");
	assert.match(notifications[0].msg, /Missing packages: 1.*Pin mismatches: 1.*Option mismatches: 1.*1\.5\.0 < 1\.6\.0.*\/xiegent-sync/);
	assert.doesNotMatch(notifications[0].msg, /[가-힣\n]/);
	const cmd = pi.commands.get("xiegent-sync");
	assert.match(cmd.description, /Check or sync/);
	// A settings change does not change this session.
	fs.writeFileSync(pref, JSON.stringify({ version: 1, language: "ko" }));
	await cmd.handler("--check", ctx);
	assert.match(notifications.at(-1).msg, /npm:pinned@1 -> npm:pinned@2/);
	assert.doesNotMatch(notifications.at(-1).msg, /[가-힣]/);
	await cmd.handler("--export", ctx);
	assert.match(notifications.at(-1).msg, /--export candidates \(1\):/);
	assert.deepEqual(JSON.parse(notifications.at(-1).msg.split("\n").slice(1).join("\n")), ["npm:local-only"]);
	await cmd.handler("--bad-flag", ctx);
	assert.match(notifications.at(-1).msg, /Usage: \/xiegent-sync/);
	assert.equal(fs.readFileSync(file, "utf8"), before);
	assert.deepEqual(calls, []);
	await cmd.handler("", ctx);
	assert.deepEqual(calls, [[["install", "npm:missing"], false], [["install", "npm:pinned@2"], false]]);
	assert.equal(notifications.at(-1).level, "error");
	assert.match(notifications.at(-1).msg, /Installed or updated: 1.*backup: settings.json.bak.123.*npm:missing: 외부 \{count\} \$&/);
	assert.match(notifications.at(-1).msg, /\/reload.*pi update --self/);
	assert.equal(fs.readFileSync(path.join(agentDir, "settings.json.bak.123"), "utf8"), before);

	fs.writeFileSync(file, "{ broken");
	await cmd.handler("", ctx);
	assert.equal(notifications.at(-1).level, "error");
	assert.match(notifications.at(-1).msg, /Stopped: Could not parse settings.json.*not modified/);
	assert.equal(fs.readFileSync(file, "utf8"), "{ broken");
	assert.equal(calls.length, 2);
	fs.writeFileSync(path.join(repoDir, "config", "packages.json"), "{}");
	await cmd.handler("--export", ctx);
	assert.match(notifications.at(-1).msg, /--export failed: Invalid minPiVersion/);
	startUiSession(agentDir, "sync-ko", false);
	await cmd.handler("--bad-flag", ctx);
	assert.match(notifications.at(-1).msg, /사용법: \/xiegent-sync/);
});

test("env sync locale keys have matching named placeholders", async () => {
	const { ENV_SYNC_TEXT } = await import("../extensions/xiegent-ux/env-sync/messages.ts");
	const fields = (text) => (text.match(/\{\w+\}/g) ?? []).sort();
	for (const [key, pair] of Object.entries(ENV_SYNC_TEXT)) {
		assert.deepEqual(Object.keys(pair).sort(), ["en", "ko"], key);
		assert.deepEqual(fields(pair.en), fields(pair.ko), key);
		assert.doesNotMatch(pair.en, /[가-힣]/, key);
	}
});
