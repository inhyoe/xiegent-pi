/**
 * xiegent-notify 순수 모듈: pi import 없음, 시험이 직접 import한다.
 * OS 알림 본문 정리와 채널 선택, 각 채널용 스크립트/시퀀스 생성을 맡는다.
 * 실제 발송은 index.ts가 agent_settled와 ask_user tool_call에서 수행한다.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import type { UiLanguage } from "../../shared/ui-language.ts";

/** 알림 채널: off(발송 안 함), OSC 777(대부분 터미널), OSC 99(kitty), Windows 토스트, macOS osascript. */
export type NotifyChannel = "off" | "osc777" | "osc99" | "windows-toast" | "macos";

export const NOTIFY_TEXT = {
	ko: { done: "작업이 끝났습니다", askTitle: "xiegent: 답변 필요", askBody: "답변이 필요합니다" },
	en: { done: "Task finished", askTitle: "xiegent: Answer needed", askBody: "An answer is needed" },
} satisfies Record<UiLanguage, Record<string, string>>;

/**
 * 마지막 응답 텍스트를 알림 본문 한 줄로 정리한다.
 * 줄바꿈·연속 공백은 공백 하나로, 앞뒤 공백 제거, 마크다운 기호(#, *, `, >)와
 * 링크 문법([텍스트](주소) → 텍스트)은 가볍게 제거한다.
 * 빈 값이면 기본 문구를, max를 넘으면 max-1자까지 자르고 '…'를 붙인다.
 */
export function notificationBody(text: string | undefined, max = 120, fallback = NOTIFY_TEXT.ko.done): string {
	if (text === undefined || text === null) return fallback;
	let s = String(text);
	// 링크 문법 [텍스트](주소) → 텍스트
	s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
	// 마크다운 기호 제거
	s = s.replace(/[#>*`]+/g, "");
	// 줄바꿈·연속 공백을 공백 하나로, 앞뒤 공백 제거
	s = s.replace(/\s+/g, " ").trim();
	if (!s) return fallback;
	if (s.length > max) s = `${s.slice(0, max - 1)}…`;
	return s;
}

/**
 * ask_user 입력에서 알림 본문으로 쓸 질문을 꺼낸다: question, 없으면 questions[0].question, 없으면 undefined.
 * 입력이 배열·객체가 아니거나 질문이 문자열이 아니면 undefined.
 */
export function taskQuestionText(input: unknown): string | undefined {
	if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
	const record = input as Record<string, unknown>;
	if (typeof record.question === "string" && record.question !== "") return record.question;
	const first = Array.isArray(record.questions) ? record.questions[0] : undefined;
	if (first && typeof first === "object" && typeof (first as Record<string, unknown>).question === "string") {
		const q = (first as Record<string, unknown>).question as string;
		if (q !== "") return q;
	}
	return undefined;
}

/**
 * 알림 채널을 고른다. XIEGENT_NOTIFY=off면 'off'.
 * win32이거나 WT_SESSION(Windows Terminal, WSL 포함)이 있으면 'windows-toast'.
 * darwin이면 'macos'. KITTY_WINDOW_ID가 있으면 'osc99'. 그 외 'osc777'.
 */
export function pickChannel(env: Record<string, string | undefined>, platform: string): NotifyChannel {
	if ((env.XIEGENT_NOTIFY ?? "").trim().toLowerCase() === "off") return "off";
	if (platform === "win32" || env.WT_SESSION) return "windows-toast";
	if (platform === "darwin") return "macos";
	if (env.KITTY_WINDOW_ID) return "osc99";
	return "osc777";
}

/** osascript -e용 AppleScript 문자열. 따옴표와 백슬래시를 이스케이프한다. */
export function buildMacosScript(title: string, body: string): string {
	const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
	return `display notification "${esc(body)}" with title "${esc(title)}"`;
}

/** 알림을 누르면 런처가 받는 URI. 숫자는 이 pi 프로세스의 id다. */
export function focusUri(pid: number): string {
	return `xiegent-focus:${pid}`;
}

/** XML 텍스트·속성 값 이스케이프(& < > " ')와 XML이 담지 못하는 제어문자 제거. */
function xmlEscape(s: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0이 금지하는 제어문자를 걷어내는 의도적 사용
	return s
		.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&apos;");
}

/** ToastGeneric 본문: 클릭하면 xiegent-focus URI가 열리도록 activationType="protocol"로 만든다. */
export function buildWindowsToastXml(title: string, body: string, launchUri: string): string {
	return (
		`<toast activationType="protocol" launch="${xmlEscape(launchUri)}">` +
		'<visual><binding template="ToastGeneric">' +
		`<text>${xmlEscape(title)}</text><text>${xmlEscape(body)}</text>` +
		"</binding></visual></toast>"
	);
}

/**
 * PowerShell 토스트 스크립트. 작은따옴표(ASCII ', U+2018 ‘, U+2019 ’, U+201A ‚, U+201B ‛)를 이스케이프한다.
 * launchUri가 있으면(Win32) ToastGeneric XML로 만들어 클릭이 런처로 돌아오고,
 * 없으면(WSL처럼 platform이 win32가 아닌 windows-toast 경로) 오늘의 ToastText01 그대로다.
 */
export function buildWindowsToastScript(title: string, body: string, launchUri?: string): string {
	const esc = (s: string) => s.replace(/['\u2018\u2019\u201A\u201B]/g, "''");
	const type = "Windows.UI.Notifications";
	const mgr = `[${type}.ToastNotificationManager, ${type}, ContentType = WindowsRuntime]`;
	if (launchUri !== undefined) {
		// 제목·본문은 먼저 XML로 이스케이프하고, 그 XML 전체를 PowerShell 작은따옴표 문자열로 넣는다.
		const doc = buildWindowsToastXml(title, body, launchUri);
		return [
			`${mgr} > $null`,
			`$doc = [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom, ContentType = WindowsRuntime]::new()`,
			`$doc.LoadXml('${esc(doc)}')`,
			`$toast = [${type}.ToastNotification]::new($doc)`,
			`[${type}.ToastNotificationManager]::CreateToastNotifier('${esc(title)}').Show($toast)`,
		].join("; ");
	}
	const template = `[${type}.ToastTemplateType]::ToastText01`;
	const toast = `[${type}.ToastNotification]::new($xml)`;
	return [
		`${mgr} > $null`,
		`$xml = [${type}.ToastNotificationManager]::GetTemplateContent(${template})`,
		`$xml.GetElementsByTagName('text')[0].AppendChild($xml.CreateTextNode('${esc(body)}')) > $null`,
		`[${type}.ToastNotificationManager]::CreateToastNotifier('${esc(title)}').Show(${toast})`,
	].join("; ");
}

/** TERM_PROGRAM → 그 터미널 앱의 macOS 번들 id. */
const TERM_PROGRAM_BUNDLES: Record<string, string> = {
	Apple_Terminal: "com.apple.Terminal",
	"iTerm.app": "com.googlecode.iterm2",
	WarpTerminal: "dev.warp.Warp-Stable",
	vscode: "com.microsoft.VSCode",
	ghostty: "com.mitchellh.ghostty",
};

/**
 * terminal-notifier -activate에 쓸 번들 id. __CFBundleIdentifier가 안전한 모양이면 그것,
 * 아니면 TERM_PROGRAM 매핑, 둘 다 없으면 undefined(-activate를 뺀다).
 */
export function macBundleId(env: Record<string, string | undefined>): string | undefined {
	const own = env.__CFBundleIdentifier;
	if (own !== undefined && /^[A-Za-z0-9.-]+$/.test(own)) return own;
	const term = env.TERM_PROGRAM;
	return term === undefined ? undefined : TERM_PROGRAM_BUNDLES[term];
}

/** terminal-notifier 인자(argv). bundleId가 없으면 -activate를 뺀다. */
export function buildTerminalNotifierArgs(title: string, body: string, bundleId: string | undefined): string[] {
	const args = ["-title", title, "-message", body];
	if (bundleId !== undefined) args.push("-activate", bundleId);
	return args;
}

/**
 * xiegent-focus URI 스킴을 HKCU에 등록하는 reg.exe 호출들(argv 배열: 셸을 거치지 않는다).
 * launcherPath는 창을 만들지 않는 런처(GUI 하위 시스템)의 절대 경로다(PATH에 기대지 않는다).
 * powershell.exe를 직접 부르면 콘솔 창이 먼저 뜨므로 거치지 않는다.
 */
export const FOCUS_REGISTRY_ROOT = "HKCU\\Software\\Classes\\xiegent-focus";

/** 레지스트리에 남는 클릭 명령: 따옴표로 감싼 런처 경로 + explorer가 넣는 URI 자리. */
export function focusRegistryCommand(launcherPath: string): string {
	return `"${launcherPath}" "%1"`;
}

/** 지금 레지스트리에 저장된 클릭 명령을 읽는 reg.exe 호출(다르면 다시 등록한다). */
export function focusSchemeQuery(): { file: string; args: string[] } {
	return { file: "reg.exe", args: ["query", `${FOCUS_REGISTRY_ROOT}\\shell\\open\\command`, "/ve"] };
}

export function focusSchemeRegistration(launcherPath: string): { file: string; args: string[] }[] {
	const root = FOCUS_REGISTRY_ROOT;
	const command = focusRegistryCommand(launcherPath);
	return [
		{ file: "reg.exe", args: ["add", root, "/ve", "/d", "URL:xiegent focus", "/f"] },
		{ file: "reg.exe", args: ["add", root, "/v", "URL Protocol", "/d", "", "/f"] },
		{ file: "reg.exe", args: ["add", `${root}\\shell\\open\\command`, "/ve", "/d", command, "/f"] },
	];
}

/** Windows 시스템 루트(env.SystemRoot, 없으면 C:\Windows). */
export function windowsSystemRoot(env: Record<string, string | undefined>): string {
	const root = env.SystemRoot ?? env.SYSTEMROOT;
	return root !== undefined && root.trim() !== "" ? root : "C:\\Windows";
}

/**
 * 절대 경로의 reg.exe와 powershell.exe. PATH·별칭에 기대지 않으려고 시스템 경로를 직접 만든다.
 * platform이 win32가 아닌 환경에서도 같은 모양이 나오도록 path.win32로 조립한다.
 */
export function windowsBinaryPaths(env: Record<string, string | undefined>): {
	reg: string;
	powershell: string;
} {
	const root = windowsSystemRoot(env);
	return {
		reg: path.win32.join(root, "System32", "reg.exe"),
		powershell: path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
	};
}

/**
 * 런처(focus-launcher.cs)를 빌드하는 csc.exe의 절대 경로(.NET Framework 4는 Windows 10/11에 함께 온다).
 * PATH는 보지 않는다. 없거나 빌드가 실패하면 호출자가 등록을 건너뛴다.
 */
export function windowsCompilerPath(env: Record<string, string | undefined>): string {
	const root = windowsSystemRoot(env);
	return path.win32.join(root, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
}

/** terminal-notifier 후보 절대 경로(Apple Silicon Homebrew, Intel Homebrew). */
export const TERMINAL_NOTIFIER_PATHS = [
	"/opt/homebrew/bin/terminal-notifier",
	"/usr/local/bin/terminal-notifier",
];

/** 후보 중 처음 존재하는 terminal-notifier 절대 경로, 없으면 undefined. */
export function findTerminalNotifier(exists: (file: string) => boolean): string | undefined {
	for (const candidate of TERMINAL_NOTIFIER_PATHS) {
		try {
			if (exists(candidate)) return candidate;
		} catch {
			// 확인 실패는 '없음'으로 본다.
		}
	}
	return undefined;
}

/** 런처 원본(.cs) 이름: 홈 사본에 두고 csc로 빌드한다. */
export const FOCUS_LAUNCHER_SOURCE = "focus-launcher.cs";

/** 빌드해 둔 런처 실행 파일 이름(GUI 하위 시스템, 클릭이 창을 만들지 않는다). */
export const FOCUS_LAUNCHER_EXE = "xiegent-focus.exe";

/** exe가 지금 .cs로 빌드됐다는 증거(원본 sha256). 빌드가 실패하면 쓰지 않는다. */
export const FOCUS_LAUNCHER_STAMP = "xiegent-focus.stamp";

/** csc의 출력 자리(성공한 뒤에만 exe로 rename한다). */
export const FOCUS_LAUNCHER_TEMP_PREFIX = "xiegent-focus.";

/** 홈 사본 디렉터리(<home>/.xiegent/bin). */
export function focusScriptHomeDir(home: string): string {
	return path.join(home, ".xiegent", "bin");
}

/** 런처 실행 파일의 절대 경로(레지스트리에 등록하는 경로). */
export function focusLauncherPath(home: string): string {
	return path.join(focusScriptHomeDir(home), FOCUS_LAUNCHER_EXE);
}

/** 사본에 필요한 파일 기능(시험이 실제 홈을 건드리지 않도록 주입한다). */
export interface NotifyFs {
	readFileSync(file: string, encoding: "utf8"): string;
	writeFileSync(file: string, data: string): void;
	mkdirSync(dir: string, options: { recursive: true }): void;
	existsSync(file: string): boolean;
	/** 링크 여부 확인용. 없는 경로면 면진다(ENOENT). */
	lstatSync(file: string): { isSymbolicLink(): boolean };
	/** 빌드 산출물을 exe 자리로 옮긴다(같은 디렉터리라 rename이 원자적이다). */
	renameSync(from: string, to: string): void;
	/** 빌드 실패 시 temp를 지운다. 없는 경로면 면진다. */
	unlinkSync(file: string): void;
}

/** 해당 경로가 링크(심볼릭 링크·정션)인가. 없으면 false. 확인 실패는 true(안전한 쪽). */
function isLink(fs: NotifyFs, file: string): boolean {
	try {
		const stats = fs.lstatSync(file);
		return typeof stats.isSymbolicLink === "function" ? stats.isSymbolicLink() : false;
	} catch (error) {
		const code = (error as { code?: string }).code;
		if (code === "ENOENT" || code === "ENOTDIR") return false;
		// 확인할 수 없으면 링크로 본다(경로를 따라 쓰지 않는다).
		return true;
	}
}

/** 링크 여부를 볼 경로들: <home>/.xiegent, 그 안의 bin, 이번에 쓰려는 대상들. */
function linkCheckedTargets(home: string, targets: string[]): string[] {
	const dir = focusScriptHomeDir(home);
	return [path.dirname(dir), dir, ...targets];
}

/**
 * 런처 원본(.cs)과 빌드 산출물의 위치. 레지스트리에는 실행 파일 경로를 등록하고,
 * 실행 파일은 창을 직접 찾아 포커스를 준다(powershell.exe를 부르지 않는다).
 * stamp는 "이 exe가 지금 .cs로 빌드됐다"는 증거다(원본 해시). csc가 실패하면 stamp를 쓰지 않으므로,
 * 다음 세션이 내용이 같은 .cs만 보고 옛 exe를 재사용하는 일이 없다.
 * temp는 csc의 출력 자리다: 성공한 뒤에만 exe로 rename한다.
 */
export function focusLauncherPaths(home: string, pid = process.pid): LauncherInstall {
	const dir = focusScriptHomeDir(home);
	return {
		source: path.join(dir, FOCUS_LAUNCHER_SOURCE),
		exe: focusLauncherPath(home),
		stamp: path.join(dir, FOCUS_LAUNCHER_STAMP),
		temp: path.join(dir, FOCUS_LAUNCHER_TEMP_PREFIX + pid + ".tmp.exe"),
		compile: true,
	};
}

/** 런처 csc 빌드 인자(argv 배열: 셸을 거치지 않는다). /target:winexe라 콘솔 창이 생기지 않는다. */
export function focusLauncherCompileArgs(source: string, exe: string): string[] {
	return ["/nologo", "/target:winexe", "/optimize+", `/out:${exe}`, source];
}

/** 런처 원본의 해시(stamp에 적는 값). */
export function launcherSourceHash(source: string): string {
	return createHash("sha256").update(source, "utf8").digest("hex");
}

/** 런처 사본 설치 상태: compile이면 csc로 temp를 빌드한 뒤 commitFocusLauncher를 부른다. */
export interface LauncherInstall {
	source: string;
	exe: string;
	stamp: string;
	temp: string;
	compile: boolean;
}

/**
 * 런처 원본을 <home>/.xiegent/bin에 두고 빌드가 필요한지 판단한다.
 * stamp가 지금 원본의 해시와 같고 실행 파일이 있으면 빌드하지 않는다(compile: false).
 * 그 외에는 원본을 쓰고 compile: true를 돌려줘 호출자가 temp로 빌드하게 한다:
 * 원본만 새로 쓰고 csc가 실패해도 stamp는 그대로라 다음 세션이 반드시 다시 빌드한다.
 * 디렉터리나 네 대상(원본·exe·stamp·temp) 중 하나라도 링크면 undefined.
 */
export function installFocusLauncherSource(
	fs: NotifyFs,
	home: string,
	launcherSource: string,
	pid = process.pid,
): LauncherInstall | undefined {
	const paths = focusLauncherPaths(home, pid);
	for (const candidate of linkCheckedTargets(home, [paths.source, paths.exe, paths.stamp, paths.temp])) {
		if (isLink(fs, candidate)) return undefined;
	}
	const hash = launcherSourceHash(launcherSource);
	let stamped = false;
	try {
		stamped = fs.readFileSync(paths.stamp, "utf8").trim() === hash;
	} catch {
		stamped = false;
	}
	if (stamped && fs.existsSync(paths.exe)) return { ...paths, compile: false };
	try {
		fs.mkdirSync(focusScriptHomeDir(home), { recursive: true });
		fs.writeFileSync(paths.source, launcherSource);
	} catch {
		return undefined;
	}
	return { ...paths, compile: true };
}

/**
 * 빌드 성공 처리: temp를 exe로 덮어쓰고 그 다음에 stamp를 쓴다.
 * 순서가 핵심이다: exe가 실제로 바뀐 뒤에만 stamp가 새로워지므로, 중간에 죽어도
 * "stamp는 새것인데 exe는 옛것" 상태로 등록되지 않는다(rename이 실패하면 stamp를 건드리지 않는다).
 */
export function commitFocusLauncher(
	fs: NotifyFs,
	install: LauncherInstall,
	launcherSource: string,
): boolean {
	try {
		fs.renameSync(install.temp, install.exe);
	} catch {
		discardFocusLauncher(fs, install);
		return false;
	}
	try {
		fs.writeFileSync(install.stamp, launcherSourceHash(launcherSource));
	} catch {
		return false;
	}
	return fs.existsSync(install.exe);
}

/** 빌드 실패 처리: temp만 지우고 exe도 stamp도 건드리지 않는다. */
export function discardFocusLauncher(fs: NotifyFs, install: LauncherInstall): void {
	try {
		fs.unlinkSync(install.temp);
	} catch {
		// 없거나 지울 수 없으면 그대로 둔다(등록은 어차피 하지 않는다).
	}
}

/** OSC 시퀀스에 넣기 전 제어문자를 제거한다. */
function stripControls(s: string): string {
	// biome-ignore lint/suspicious/noControlCharactersInRegex: OSC 페이로드에서 제어문자를 걷어내는 의도적 사용
	return s.replace(/[\x00-\x1f\x7f]/g, "");
}

/**
 * Orca Program Status Protocol(OSC 7501) 보고. Orca는 `blocked`를 받으면 패널을 '입력 필요'로 표시하고
 * 데스크톱 알림을 보낸다(설정 agentNeedsInput). 문법은 Orca `out/shared/program-status/protocol.js`와
 * pi-bolt `formatProgramStatus`를 따른다: `state=..:app=..:kind=..:msg=<base64 UTF-8>`. msg에 제어 문자가 있으면 Orca가
 * 보고 전체를 버리므로 공백으로 바꾸고, 풀어서 2048바이트를 넘지 않게 글자 경계에서 자른다.
 */
export const PROGRAM_STATUS_APP = "pi";
export const PROGRAM_STATUS_MAX_MSG_BYTES = 2048;
export type ProgramStatusState = "blocked" | "working" | "clear";

function truncateUtf8Bytes(text: string, maxBytes: number): string {
	let bytes = 0;
	let out = "";
	for (const ch of text) {
		const size = Buffer.byteLength(ch, "utf8");
		if (bytes + size > maxBytes) break;
		bytes += size;
		out += ch;
	}
	return out;
}

export function encodeProgramStatus(state: ProgramStatusState, opts: { kind?: "question"; message?: string } = {}): string {
	const pairs = [`state=${state}`, `app=${PROGRAM_STATUS_APP}`];
	if (state === "blocked" && opts.kind) pairs.push(`kind=${opts.kind}`);
	// biome-ignore lint/suspicious/noControlCharactersInRegex: Orca가 풀어 본 msg에 C0·DEL·C1이 있으면 보고를 버린다
	const cleaned = (opts.message ?? "").replace(/[\u0000-\u001f\u007f-\u009f]+/g, " ").replace(/\s+/g, " ").trim();
	const message = truncateUtf8Bytes(cleaned, PROGRAM_STATUS_MAX_MSG_BYTES);
	if (state === "blocked" && message) pairs.push(`msg=${Buffer.from(message, "utf8").toString("base64")}`);
	return `\x1b]7501;${pairs.join(":")}\x1b\\`;
}

/** Orca 패널 안에서 도는가: Orca가 패널·터미널에 넣는 환경변수(orca-worker.ts 주석 참고). */
export function insideOrca(env: Record<string, string | undefined>): boolean {
	return Boolean(env.ORCA_PANE_KEY?.trim() || env.ORCA_TERMINAL_HANDLE?.trim());
}

/** 공식 예제와 같은 OSC 777 알림 시퀀스 문자열. */
export function encodeOsc777(title: string, body: string): string {
	return `\x1b]777;notify;${stripControls(title)};${stripControls(body)}\x07`;
}

/** 공식 예제와 같은 OSC 99(kitty) 알림 시퀀스 문자열. */
export function encodeOsc99(title: string, body: string): string {
	const t = stripControls(title);
	const b = stripControls(body);
	return `\x1b]99;i=1:d=0;${t}\x1b\\\x1b]99;i=1:p=body;${b}\x1b\\`;
}
