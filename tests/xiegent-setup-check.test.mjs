import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
	DIAGNOSTIC_MESSAGES,
	runChecks,
	formatHuman,
	exitCodeFor,
} from "../skills/xiegent-setup/check.mjs";
import { tmpDir } from "./tmp.mjs";

const LINKED = [
	"xiegent-task.json",
	"APPEND_SYSTEM.md",
	"xiegent-memory.json",
	"xiegent-clarify.json",
];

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

const EXPECTED_IDS = [
	"node-version",
	"pi-binary",
	"pi-version",
	"git-gh",
	"config-symlinks",
	"models-json",
	"linked-config-json",
	"duplicate-copy",
	"package-registered",
	"companion-packages",
	"memory-store",
];

function makeWhich(map) {
	return (cmd) => map[cmd] ?? null;
}

const GOOD_MAP = { pi: "/bin/pi", git: "/usr/bin/git", gh: "/usr/bin/gh" };

// 전부 갖춰진 임시 환경. 실제 사용자 홈은 건드리지 않는다.
function setupGood({ withMemory = true } = {}) {
	const repoDir = tmpDir("check-repo-");
	const agentDir = tmpDir("check-agent-");
	const home = tmpDir("check-home-");
	fs.mkdirSync(path.join(repoDir, "config"), { recursive: true });
	for (const name of LINKED) {
		const body = name.endsWith(".json")
			? JSON.stringify({ ok: true })
			: "# test\n";
		fs.writeFileSync(path.join(repoDir, "config", name), body);
		fs.symlinkSync(
			path.join(repoDir, "config", name),
			path.join(agentDir, name),
		);
	}
	const models = path.join(agentDir, "models.json");
	fs.writeFileSync(models, JSON.stringify({ models: [] }));
	fs.chmodSync(models, 0o600);
	fs.writeFileSync(
		path.join(repoDir, "config", "packages.json"),
		JSON.stringify({ minPiVersion: "1.4.0", packages: STANDARD_PACKAGES }),
	);
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ packages: [repoDir, "../../pi-telegram", ...STANDARD_PACKAGES] }),
	);
	fs.mkdirSync(path.join(repoDir, "extensions", "xiegent-memory"), {
		recursive: true,
	});
	fs.mkdirSync(path.join(repoDir, "skills", "xiegent-task"), {
		recursive: true,
	});
	if (withMemory) {
		fs.mkdirSync(path.join(home, ".xiegent", "memory"), { recursive: true });
	}
	const opts = {
		agentDir,
		repoDir,
		home,
		env: { HOME: home },
		which: makeWhich(GOOD_MAP),
		nodeVersion: "v22.19.0",
		piVersion: "1.6.0",
	};
	return { agentDir, repoDir, home, opts };
}

function byId(results, id) {
	const found = results.find((r) => r.id === id);
	assert.ok(found, `항목 ${id}가 결과에 있어야 함`);
	return found;
}

test("전부 갖춰진 환경: fail이 없고 종료 코드 0", () => {
	const { opts } = setupGood();
	const results = runChecks(opts);
	assert.deepEqual(
		results.map((r) => r.id),
		EXPECTED_IDS,
	);
	for (const r of results) {
		assert.notEqual(r.status, "fail", `${r.id}는 fail이 아니어야 함`);
	}
	assert.equal(exitCodeFor(results), 0);
});

test("Node 22.19.0은 통과하고 22.18.x, 이전 메이저, prerelease는 거절한다", () => {
	const { opts } = setupGood();
	for (const nodeVersion of ["v22.18.9", "v20.19.0", "v22.19.0-rc.1", "unrecognized"]) {
		const results = runChecks({ ...opts, nodeVersion });
		const check = byId(results, "node-version");
		assert.equal(check.status, "fail", nodeVersion);
		assert.match(check.fix, /22\.19\.0/);
		assert.equal(exitCodeFor(results), 1);
	}
	for (const nodeVersion of ["v22.19.0", "v22.20.0", "v24.0.0"]) {
		const results = runChecks({ ...opts, nodeVersion });
		assert.equal(byId(results, "node-version").status, "pass", nodeVersion);
		assert.equal(exitCodeFor(results), 0);
	}
});

test("pi 없음(which가 null): pi-binary fail", () => {
	const { opts } = setupGood();
	const results = runChecks({
		...opts,
		which: makeWhich({ git: "/usr/bin/git", gh: "/usr/bin/gh" }),
	});
	assert.equal(byId(results, "pi-binary").status, "fail");
	assert.equal(exitCodeFor(results), 1);
});

test("git 없음: git-gh fail", () => {
	const { opts } = setupGood();
	const results = runChecks({
		...opts,
		which: makeWhich({ pi: "/bin/pi", gh: "/usr/bin/gh" }),
	});
	assert.equal(byId(results, "git-gh").status, "fail");
	assert.equal(exitCodeFor(results), 1);
});

test("gh만 없음: git-gh warn (fail 아님)", () => {
	const { opts } = setupGood();
	const results = runChecks({
		...opts,
		which: makeWhich({ pi: "/bin/pi", git: "/usr/bin/git" }),
	});
	assert.equal(byId(results, "git-gh").status, "warn");
	assert.equal(exitCodeFor(results), 0);
});

test("심볼릭 링크 하나가 없으면 config-symlinks fail", () => {
	const { agentDir, opts } = setupGood();
	fs.rmSync(path.join(agentDir, "APPEND_SYSTEM.md"));
	const results = runChecks(opts);
	const item = byId(results, "config-symlinks");
	assert.equal(item.status, "fail");
	assert.match(item.detail, /APPEND_SYSTEM\.md/);
	assert.equal(exitCodeFor(results), 1);
});

test("심볼릭 링크가 다른 대상을 가리키면 config-symlinks fail", () => {
	const { agentDir, repoDir, opts } = setupGood();
	const link = path.join(agentDir, "xiegent-memory.json");
	fs.rmSync(link);
	fs.symlinkSync(
		path.join(repoDir, "config", "xiegent-task.json"),
		link,
	);
	const results = runChecks(opts);
	const item = byId(results, "config-symlinks");
	assert.equal(item.status, "fail");
	assert.match(item.detail, /xiegent-memory\.json/);
	assert.equal(exitCodeFor(results), 1);
});

test("models.json 없음: models-json fail", () => {
	const { agentDir, opts } = setupGood();
	fs.rmSync(path.join(agentDir, "models.json"));
	const results = runChecks(opts);
	assert.equal(byId(results, "models-json").status, "fail");
	assert.equal(exitCodeFor(results), 1);
});

test("models.json 깨진 JSON: models-json fail", () => {
	const { agentDir, opts } = setupGood();
	fs.writeFileSync(path.join(agentDir, "models.json"), "{ 깨짐");
	const results = runChecks(opts);
	assert.equal(byId(results, "models-json").status, "fail");
	assert.equal(exitCodeFor(results), 1);
});

test("링크된 설정 JSON이 깨지면 linked-config-json fail", () => {
	const { repoDir, opts } = setupGood();
	fs.writeFileSync(
		path.join(repoDir, "config", "xiegent-memory.json"),
		"{ 깨짐",
	);
	const results = runChecks(opts);
	const item = byId(results, "linked-config-json");
	assert.equal(item.status, "fail");
	assert.match(item.detail, /xiegent-memory\.json/);
	assert.equal(exitCodeFor(results), 1);
});

test("중복 extensions 사본이 있으면 duplicate-copy warn", () => {
	const { agentDir, opts } = setupGood();
	fs.mkdirSync(path.join(agentDir, "extensions", "xiegent-memory"), {
		recursive: true,
	});
	const results = runChecks(opts);
	const item = byId(results, "duplicate-copy");
	assert.equal(item.status, "warn");
	assert.match(item.detail, /extensions\/xiegent-memory/);
	assert.equal(exitCodeFor(results), 0);
});

test("메모리 저장소가 없으면 memory-store info (fail 아님, 종료 코드 0)", () => {
	const { opts } = setupGood({ withMemory: false });
	const results = runChecks(opts);
	assert.equal(byId(results, "memory-store").status, "info");
	assert.ok(
		results.every((r) => r.status !== "fail"),
		"fail 항목이 없어야 함",
	);
	assert.equal(exitCodeFor(results), 0);
});

test("formatHuman 출력에 항목 label과 상태가 포함됨", () => {
	const { opts } = setupGood();
	const good = runChecks(opts);
	const out = formatHuman(good);
	assert.match(out, /\[PASS\] Node 버전/);
	assert.match(out, /pi 실행 파일/);

	const bad = runChecks({ ...opts, nodeVersion: "v20.19.0" });
	const badOut = formatHuman(bad);
	assert.match(badOut, /\[FAIL\] Node 버전/);
	assert.match(badOut, /고치는 법/);
});

test("pi-version: Pi-Bolt 형식과 v 접두사 버전을 선행 semver로 파싱해 통과한다", () => {
	const { opts } = setupGood();
	const bolt = runChecks({ ...opts, piVersion: "1.6.0 (Pi-Bolt 1.3.0, darwin-arm64, JIT off)" });
	assert.equal(byId(bolt, "pi-version").status, "pass");

	const vPrefixed = runChecks({ ...opts, piVersion: "v1.4.0" });
	assert.equal(byId(vPrefixed, "pi-version").status, "pass");
});

test("pi-version: execFile 주입으로 pi --version 실행 및 구버전/실패를 안전 경고한다", () => {
	const { opts } = setupGood();
	delete opts.piVersion;
	const calls = [];
	const ok = runChecks({
		...opts,
		execFile: (bin, args) => {
			calls.push([bin, args]);
			return "1.5.2 (Pi-Bolt 1.2.1, win32-x64, JIT off)\n";
		},
	});
	assert.deepEqual(calls, [["/bin/pi", ["--version"]]]);
	assert.equal(byId(ok, "pi-version").status, "pass");

	const old = runChecks({ ...opts, piVersion: "1.3.9" });
	const oldItem = byId(old, "pi-version");
	assert.equal(oldItem.status, "warn");
	assert.match(oldItem.detail, /1\.3\.9/);
	assert.match(oldItem.fix ?? "", /pi update --self/);

	const empty = runChecks({ ...opts, piVersion: "" });
	assert.equal(byId(empty, "pi-version").status, "warn");

	const failed = runChecks({
		...opts,
		execFile: () => {
			throw new Error("spawn failed");
		},
	});
	assert.equal(byId(failed, "pi-version").status, "warn");
});

test("companion-packages: 누락·핀 불일치·옵션 불일치를 감지하고 fix에 /xiegent-sync와 install.sh를 안내한다", () => {
	const { agentDir, opts } = setupGood();
	const drifted = STANDARD_PACKAGES.map((p) => {
		if (typeof p === "object") return "npm:context-mode"; // 옵션 불일치
		if (p.includes("pi-stereo-view")) return "git:github.com/inhyoe/pi-stereo-view@oldref"; // 핀 불일치
		return p;
	}).filter((p) => p !== "npm:pi-ide"); // 누락
	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ packages: [opts.repoDir, "../../pi-telegram", ...drifted] }),
	);
	const results = runChecks(opts);
	const item = byId(results, "companion-packages");
	assert.equal(item.status, "warn");
	assert.match(item.detail, /누락 1개/);
	assert.match(item.detail, /핀 불일치 1개/);
	assert.match(item.detail, /옵션 불일치 1개/);
	assert.match(item.fix ?? "", /\/xiegent-sync/);
	assert.match(item.fix ?? "", /install\.sh/);
});

test("companion-packages: settings.json 손상 또는 packages.json 비정상 스펙에도 예외 없이 warn 반환", () => {
	const { agentDir, repoDir, opts } = setupGood();
	fs.writeFileSync(path.join(agentDir, "settings.json"), "{ broken");
	const corruptRes = runChecks(opts);
	assert.equal(byId(corruptRes, "companion-packages").status, "warn");

	fs.writeFileSync(
		path.join(agentDir, "settings.json"),
		JSON.stringify({ packages: [repoDir, ...STANDARD_PACKAGES] }),
	);
	fs.writeFileSync(
		path.join(repoDir, "config", "packages.json"),
		JSON.stringify({ minPiVersion: "1.4.0", packages: ["npm:foo;rm -rf /"] }),
	);
	const badSpecRes = runChecks(opts);
	assert.equal(byId(badSpecRes, "companion-packages").status, "warn");
	assert.match(byId(badSpecRes, "companion-packages").detail, /유효하지 않은 패키지 스펙/);
});

test("pi-version: Windows cmd-shim(.cmd) 래퍼와 확장자 포함 PI(pi.cmd)를 shell:false로 언래핑해 실행한다", { skip: process.platform !== "win32" }, () => {
	const { opts } = setupGood();
	delete opts.piVersion;
	delete opts.which;

	// 1. 전역 npm cmd-shim 형태 ("%dp0%\node_modules\...\cli.js") + PI="pi.cmd"
	const globalDir = tmpDir("check-win-global-");
	const globalCli = path.join(globalDir, "node_modules", "@fake", "pi", "cli.js");
	fs.mkdirSync(path.dirname(globalCli), { recursive: true });
	fs.writeFileSync(globalCli, 'console.log("1.5.0");\n');
	fs.writeFileSync(
		path.join(globalDir, "pi.cmd"),
		'@ECHO off\r\n"%dp0%\\node_modules\\@fake\\pi\\cli.js" %*\r\n',
	);

	const resGlobal = runChecks({
		...opts,
		env: { ...opts.env, PI: "pi.cmd", PATH: globalDir, PATHEXT: ".CMD;.EXE;.BAT" },
	});
	assert.equal(byId(resGlobal, "pi-binary").status, "pass");
	assert.equal(byId(resGlobal, "pi-version").status, "pass");
	assert.match(byId(resGlobal, "pi-version").detail, /1\.5\.0/);

	// 2. 로컬 node_modules/.bin/pi.cmd 형태 ("%dp0%\..\@fake\pi\cli.js") + %~dp0 직접 경로 + pi-launcher.js 공존 시 오실행 방지
	const nmDir = tmpDir("check-win-nm-");
	const binDir = path.join(nmDir, "node_modules", ".bin");
	const localCli = path.join(nmDir, "node_modules", "@fake", "pi", "cli.js");
	const boltCli = path.join(binDir, "bolt-cli.js");
	fs.mkdirSync(binDir, { recursive: true });
	fs.mkdirSync(path.dirname(localCli), { recursive: true });
	fs.writeFileSync(localCli, 'console.log("1.6.1");\n');
	fs.writeFileSync(boltCli, 'console.log("1.7.0");\n');
	fs.writeFileSync(path.join(binDir, "pi-launcher.js"), 'console.log("0.0.1");\n');
	fs.writeFileSync(
		path.join(binDir, "pi.cmd"),
		'@ECHO off\r\n"%_prog%"  "%dp0%\\..\\@fake\\pi\\cli.js" %*\r\n',
	);
	fs.writeFileSync(
		path.join(binDir, "pi-bolt.cmd"),
		'@ECHO off\r\n"%~dp0bolt-cli.js" %*\r\n',
	);

	const resLocal = runChecks({
		...opts,
		env: { ...opts.env, PATH: binDir, PATHEXT: ".CMD;.EXE;.BAT" },
	});
	assert.equal(byId(resLocal, "pi-version").status, "pass");
	assert.match(byId(resLocal, "pi-version").detail, /1\.6\.1/);

	const resBolt = runChecks({
		...opts,
		env: { ...opts.env, PI: "pi-bolt.cmd", PATH: binDir, PATHEXT: ".CMD;.EXE;.BAT" },
	});
	assert.equal(byId(resBolt, "pi-version").status, "pass");
	assert.match(byId(resBolt, "pi-version").detail, /1\.7\.0/);
});

test("setup languages preserve machine results, package diagnostics and external evidence", () => {
	const { opts, agentDir } = setupGood({ withMemory: false });
	const settings = path.join(agentDir, "settings.json");
	fs.writeFileSync(settings, JSON.stringify({ packages: [opts.repoDir, "npm:context-mode", "git:github.com/inhyoe/pi-stereo-view@old"] }));
	const args = { ...opts, nodeVersion: "v21.3.1", piVersion: "1.1.1" };
	const ko = runChecks(args);
	const en = runChecks({ ...args, env: { ...opts.env, XIEGENT_DIAGNOSTIC_LANGUAGE: "en" } });
	const evidence = (items) => items.map(({ id, status }) => [id, status]);
	assert.deepEqual(evidence(en), evidence(ko));
	assert.equal(exitCodeFor(en), exitCodeFor(ko));
	assert.equal(exitCodeFor(en), 1);
	assert.match(byId(ko, "node-version").label, /버전/);
	assert.match(byId(en, "node-version").label, /Node version/);
	assert.match(byId(en, "pi-version").fix, /pi update --self/);
	const companions = byId(en, "companion-packages");
	assert.match(companions.detail, /Missing: 10/);
	assert.match(companions.detail, /Pin mismatch: 1/);
	assert.match(companions.detail, /Option mismatch: 1/);
	assert.match(companions.fix, /\/xiegent-sync/);
	assert.doesNotMatch(formatHuman(en), /[가-힣]/);
	assert.match(formatHuman(ko), /고치는 법/);
	const original = "테스트 {file} $& — 원문";
	const external = runChecks({ ...args, env: { ...opts.env, XIEGENT_DIAGNOSTIC_LANGUAGE: "en" }, piVersion: original });
	assert.ok(byId(external, "pi-version").detail.endsWith(original));
});

test("standalone diagnostics honor the pinned session or the private preference without writing it", () => {
	const { opts, agentDir } = setupGood();
	const pref = path.join(agentDir, "xiegent-ui.json");
	const original = JSON.stringify({ version: 1, language: "en", extra: 2 });
	fs.writeFileSync(pref, original);
	const env = { ...opts.env, PI_CODING_AGENT_DIR: agentDir, XIEGENT_LANGUAGE: "ko" };
	const read = (language) => byId(runChecks({ ...opts, agentDir: undefined, env: { ...env, XIEGENT_DIAGNOSTIC_LANGUAGE: language } }), "pi-binary").label;
	assert.equal(read(), "Pi executable");
	assert.equal(read("fr"), "Pi executable");
	assert.equal(read("ko"), "pi 실행 파일");
	assert.equal(fs.readFileSync(pref, "utf8"), original);
	for (const invalid of ["{ broken", '{"version":2,"language":"en"}']) {
		fs.writeFileSync(pref, invalid);
		assert.equal(read(), "pi 실행 파일");
		assert.equal(read("en"), "Pi executable");
		assert.equal(fs.readFileSync(pref, "utf8"), invalid);
	}
	fs.unlinkSync(pref);
	const other = path.join(agentDir, "other.json");
	fs.writeFileSync(other, original);
	fs.symlinkSync(other, pref);
	assert.equal(read(), "pi 실행 파일");
	assert.equal(fs.readFileSync(other, "utf8"), original);
});

test("diagnostic translations have paired, nonempty labels and matching named parameters", () => {
	const placeholders = (text) => [...text.matchAll(/\{([^{}]*)\}/g)].map(([, name]) => name).sort();
	for (const [key, messages] of Object.entries(DIAGNOSTIC_MESSAGES)) {
		assert.deepEqual(Object.keys(messages).sort(), ["en", "ko"], key);
		assert.ok(messages.en.trim() && messages.ko.trim(), key);
		assert.doesNotMatch(messages.en, /[가-힣]/, key);
		assert.deepEqual(placeholders(messages.en), placeholders(messages.ko), key);
		for (const name of placeholders(messages.en)) assert.match(name, /^[A-Za-z]+$/, key);
	}
});

test("setup CLI uses the persisted language for text and JSON, and reports missing tools without launching them", () => {
	const script = fileURLToPath(new URL("../skills/xiegent-setup/check.mjs", import.meta.url));
	const home = tmpDir("check-cli-");
	const agentDir = path.join(home, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(path.join(agentDir, "xiegent-ui.json"), JSON.stringify({ version: 1, language: "en" }));
	const env = { HOME: home, USERPROFILE: home, PATH: home, SystemRoot: process.env.SystemRoot };
	const invoke = (args, override) => {
		const result = spawnSync(process.execPath, [script, ...args], {
			env: { ...env, XIEGENT_DIAGNOSTIC_LANGUAGE: override },
			encoding: "utf8",
			windowsHide: true,
			timeout: 15_000,
		});
		assert.equal(result.status, 1, result.stderr);
		return result.stdout;
	};
	const human = invoke([]);
	assert.match(human, /\[FAIL\] Pi executable: None found: pi, pi-bolt/);
	assert.match(human, /Fix: Install Pi first/);
	assert.doesNotMatch(human, /고치는 법/);
	const en = JSON.parse(invoke(["--json"]));
	const ko = JSON.parse(invoke(["--json"], "ko"));
	assert.equal(byId(en, "pi-binary").label, "Pi executable");
	assert.equal(byId(ko, "pi-binary").label, "pi 실행 파일");
	assert.deepEqual(en.map(({ id, status }) => [id, status]), ko.map(({ id, status }) => [id, status]));
	assert.deepEqual(en.map(({ id }) => id), EXPECTED_IDS);
	assert.deepEqual(fs.readdirSync(agentDir), ["xiegent-ui.json"]);
});
