/**
 * xiegent-notify: OS 알림을 보낸다. agent_settled면 마지막 응답을, ask_user tool_call이면
 * 그 질문을 알린다(리드가 답을 기다리는 동안 멈춰 있어도 사용자가 알아채도록).
 * Orca 패널 안이면 ask_user가 답을 기다리는 동안 Orca에 OSC 7501 `blocked/question`을 보내 Orca 알림이 뜨게 하고,
 * 답이 오면 되돌린다(2026-12-07 사용자 요청: Orca에서 바로 확인).
 * XIEGENT_NOTIFY=off면 등록하지 않고, 자식 에이전트(PI_TASK_DEPTH >= 1)에서도 등록하지 않는다.
 * 알림 실패는 작업을 막으면 안 되므로 모든 경로를 try/catch로 감싼다.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFile, execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { readFileSync, writeFileSync, writeSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isOff } from "../../shared/flags.ts";
import { isOrcaInstalled } from "../../shared/orca-install.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import {
	taskQuestionText,
	buildMacosScript,
	buildTerminalNotifierArgs,
	buildWindowsToastScript,
	encodeOsc777,
	encodeOsc99,
	encodeProgramStatus,
	insideOrca,
	FOCUS_LAUNCHER_SOURCE,
	findTerminalNotifier,
	focusLauncherCompileArgs,
	focusRegistryCommand,
	focusSchemeQuery,
	focusSchemeRegistration,
	focusUri,
	commitFocusLauncher,
	discardFocusLauncher,
	installFocusLauncherSource,
	macBundleId,
	notificationBody,
	NOTIFY_TEXT,
	pickChannel,
	windowsBinaryPaths,
	windowsCompilerPath,
	type NotifyFs,
} from "./notify.ts";

const TITLE = "xiegent";
/** 런처 원본(focus-launcher.cs)이 있는 디렉터리(이 모듈 옆). */
const FOCUS_SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/** 대화 분기에서 마지막 assistant 응답 텍스트를 꺼낸다. 못 얻으면 undefined. */
function lastAssistantText(ctx: any): string | undefined {
	try {
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const m = branch[i]?.type === "message" ? branch[i].message : undefined;
			if (m?.role !== "assistant") continue;
			const c = m.content;
			const t =
				typeof c === "string"
					? c
					: Array.isArray(c)
						? c
								.filter((p: any) => p?.type === "text" && typeof p.text === "string")
								.map((p: any) => p.text)
								.join("\n")
						: "";
			if (t.trim()) return t;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** Factory maker (the clarify pattern): tests inject exec/write, env and platform. */
export interface NotifyOptions {
	/** 프로세스 실행 대체 (기본 execFile). */
	exec?: (file: string, args: string[]) => unknown;
	/** 결과를 기다리는 실행 대체(런처 빌드, 레지스트리 현재값 확인). 기본 execFileSync, 실패는 예외. */
	runSync?: (file: string, args: string[]) => string;
	/** 표준출력 쓰기 대체 (기본 writeSync(1, ...)). */
	write?: (text: string) => unknown;
	/** 채널·자식 여부 판정에 쓰는 환경 (기본 process.env). */
	env?: Record<string, string | undefined>;
	/** 채널 판정에 쓰는 플랫폼 (기본 process.platform). */
	platform?: string;
	/** 런처 사본과 빌드 산출물을 둘 홈 (기본 os.homedir()). */
	home?: string;
	/** 런처 사본용 파일 기능 (기본 node:fs). */
	fs?: NotifyFs;
	/** Orca 상태 신호 쓰기 (기본 process.stdout.write: pi TUI의 출력과 같은 줄에 서서 섪이지 않는다). */
	writeStatus?: (text: string) => unknown;
	/**
	 * pi가 스스로 Orca 상태를 보고하는가(pi-bolt는 working·done을 직접 보낸다, pi 1.4.0은 보내지 않는다).
	 * 참이면 답 뒤 working으로, 거짓이면 clear로 되돌린다. 기본: 실행 파일 이름이 pi-bolt로 시작하는가.
	 */
	builtinProgramStatus?: boolean;
	/** PATH에 orca 실행 파일이 설치돼 있는가 (기본 isOrcaInstalled(env, platform)). */
	orcaInstalled?: () => boolean;
}

export function notifyExtension(opts: NotifyOptions = {}) {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const exec = opts.exec ?? ((file: string, args: string[]) => execFile(file, args));
	const runSync =
		opts.runSync ??
		((file: string, args: string[]) =>
			execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }));
	const write = opts.write ?? ((text: string) => writeSync(1, text));
	const home = opts.home ?? os.homedir();
	const agentDir = env.PI_CODING_AGENT_DIR?.trim() || path.join(home, ".pi", "agent");
	const labels = () => NOTIFY_TEXT[getUiLanguage(agentDir)];
	const files: NotifyFs = opts.fs ?? {
		readFileSync: (file, encoding) => readFileSync(file, encoding),
		writeFileSync: (file, data) => writeFileSync(file, data),
		mkdirSync: (dir, options) => {
			fs.mkdirSync(dir, options);
		},
		existsSync: (file) => fs.existsSync(file),
		lstatSync: (file) => fs.lstatSync(file),
		renameSync: (from, to) => {
			fs.renameSync(from, to);
		},
		unlinkSync: (file) => {
			fs.unlinkSync(file);
		},
	};
	/** windows 전용 실행 파일의 절대 경로(reg.exe, powershell.exe). */
	const winBin = windowsBinaryPaths(env);
	/** 런처 빌드용 csc.exe의 절대 경로. */
	const compiler = windowsCompilerPath(env);
	/** exec를 던져도, 돌려준 Promise가 거부되어도 조용히 넘긴다(알림·등록은 실패해도 된다). */
	const quiet = (file: string, args: string[]): void => {
		try {
			const spawned: any = exec(file, args);
			if (spawned && typeof spawned.catch === "function") spawned.catch(() => {});
		} catch {
			// 무시한다.
		}
	};
	/** 이 세션이 알림을 보내는 주체인가(리드이고 XIEGENT_NOTIFY가 off가 아님). */
	const notifying = (): boolean => !isOff("XIEGENT_NOTIFY", env) && taskDepth(env) < 1;
	/** terminal-notifier 절대 경로: 한 번만 확인하고, 확인 전·없음이면 osascript를 쓴다. */
	const notifier: { resolved: boolean; path: string | undefined } = { resolved: false, path: undefined };
	const checkTerminalNotifier = (): void => {
		if (notifier.resolved) return;
		notifier.resolved = true;
		notifier.path = findTerminalNotifier((file) => files.existsSync(file));
	};
	/**
	 * 런처 원본을 홈 사본에 두고 필요한 경우에만 csc로 빌드해 실행 파일 경로를 돌려준다.
	 * csc는 bin 안의 temp로 굽고, csc가 0으로 끝나고 temp가 생긴 뒤에만 exe로 rename한 다음 stamp를 쓴다.
	 * 어느 단계든 실패하면 temp만 지우고 stamp는 그대로 두므로, 다음 세션이 반드시 다시 빌드한다
	 * (옛 exe를 새 원본으로 착각해 등록하는 일이 없다). 실패하면 undefined(등록하지 않는다).
	 */
	const launcher = { done: false, path: undefined as string | undefined };
	const ensureFocusLauncher = (): string | undefined => {
		if (launcher.done) return launcher.path;
		launcher.done = true;
		let source: string;
		try {
			source = readFileSync(path.join(FOCUS_SCRIPT_DIR, FOCUS_LAUNCHER_SOURCE), "utf8");
		} catch {
			return undefined;
		}
		let install: ReturnType<typeof installFocusLauncherSource>;
		try {
			install = installFocusLauncherSource(files, home, source);
		} catch {
			return undefined;
		}
		if (install === undefined) return undefined;
		if (install.compile) {
			let built = false;
			try {
				runSync(compiler, focusLauncherCompileArgs(install.source, install.temp));
				built = files.existsSync(install.temp);
			} catch {
				// csc가 없거나 빌드가 실패했다: temp만 지우고 등록하지 않는다.
				built = false;
			}
			if (!built || !commitFocusLauncher(files, install, source)) {
				discardFocusLauncher(files, install);
				return undefined;
			}
		}
		launcher.path = install.exe;
		return launcher.path;
	};
	/**
	 * 레지스트리에 저장된 클릭 명령. 읽지 못 하면(키가 없다) undefined.
	 * reg.exe query 출력의 REG_SZ 줄에서 값을 꺼낸다.
	 */
	const storedFocusCommand = (): string | undefined => {
		try {
			const out = runSync(winBin.reg, focusSchemeQuery().args);
			const line = String(out)
				.split(/\r?\n/)
				.map((entry) => entry.trim())
				.find((entry) => entry.includes("REG_SZ"));
			if (line === undefined) return undefined;
			return line.slice(line.indexOf("REG_SZ") + "REG_SZ".length).trim();
		} catch {
			return undefined;
		}
	};
	/**
	 * win32 리드만: xiegent-focus URI 스킴을 HKCU에 등록한다. 클릭은 런처(xiegent-focus.exe)를 거치고,
	 * 런처는 창을 직접 찾아 포커스를 준다(powershell.exe를 부르지 않는다).
	 * csc가 없거나 빌드가 실패하면 아무 것도 등록하지 않는다(창이 뜨는 것보다 포커스가 없는 편이 낫다).
	 * 이미 같은 명령이 저장돼 있으면 reg.exe를 부르지 않는다. 실패·지연이 세션을 막으면 안 된다.
	 * load가 아니라 첫 토스트 발송 직전에 한 번만 부른다(확장 로드 자체는 아무것도 하지 않는다).
	 */
	const registered = { done: false };
	const registerFocusScheme = (): void => {
		if (registered.done) return;
		registered.done = true;
		if (platform !== "win32" || !notifying()) return;
		const exe = ensureFocusLauncher();
		if (exe === undefined) return;
		const command = focusRegistryCommand(exe);
		if (storedFocusCommand() === command) return;
		for (const call of focusSchemeRegistration(exe)) {
			quiet(winBin.reg, call.args);
		}
	};
	const writeStatus = opts.writeStatus ?? ((text: string) => process.stdout.write(text));
	const builtinStatus = opts.builtinProgramStatus ?? path.basename(process.execPath).toLowerCase().startsWith("pi-bolt");
	const orcaInstalled = opts.orcaInstalled ?? (() => isOrcaInstalled(env, platform));
	/** 지금 Orca에 blocked를 보낸 상태인가: 시작·끝 신호를 한 번씩만 보낸다(ask_user는 tool_call과 herdr:blocked를 둘 다 낸다). */
	let orcaBlocked = false;
	const statusOut = (text: string): void => {
		try {
			writeStatus(text);
		} catch {
			// 상태 신호 실패가 작업을 막으면 안 된다.
		}
	};
	const orcaBlock = (message: string): void => {
		if (orcaBlocked || !insideOrca(env) || !orcaInstalled()) return;
		orcaBlocked = true;
		statusOut(encodeProgramStatus("blocked", { kind: "question", message }));
	};
	/** 답이 왔다: pi-bolt면 돌던 상태(working)로, 아니면 우리가 만든 기록을 지운다(clear). */
	const orcaUnblock = (): void => {
		if (!orcaBlocked) return;
		orcaBlocked = false;
		statusOut(encodeProgramStatus(builtinStatus ? "working" : "clear"));
	};
	/** 알림 한 번 발송: 채널 선택부터 발송까지의 예외를 모두 삼킨다. */
	const send = (title: string, body: string): void => {
		try {
			const channel = pickChannel(env, platform);
			if (channel === "off") return;
			if (channel === "macos") {
				const notifierPath = notifier.path;
				if (notifierPath !== undefined) {
					quiet(notifierPath, buildTerminalNotifierArgs(title, body, macBundleId(env)));
				} else {
					quiet("osascript", ["-e", buildMacosScript(title, body)]);
				}
			} else if (channel === "windows-toast") {
				// win32에서만 폴릭 URI를 붙인다: WSL(WT_SESSION)은 오늘의 ToastText01 그대로다.
				const uri = platform === "win32" ? focusUri(process.pid) : undefined;
				// 폴릭이 동작하려면 URI 스킴이 등록되어 있어야 한다: 첫 토스트 전에 한 번만.
				if (uri !== undefined) registerFocusScheme();
				quiet(winBin.powershell, ["-NoProfile", "-Command", buildWindowsToastScript(title, body, uri)]);
			} else if (channel === "osc99") {
				write(encodeOsc99(title, body));
			} else {
				write(encodeOsc777(title, body));
			}
		} catch {
			// 알림 실패는 무시한다.
		}
	};
	return (pi: ExtensionAPI): void => {
		if (isOff("XIEGENT_NOTIFY", env)) return;
		if (taskDepth(env) >= 1) return;
		// 로드 시점에는 아무 것도 실행·기입하지 않는다(등록은 첫 토스트 직전에).
		if (platform === "darwin") checkTerminalNotifier();
		pi.on("agent_settled", (_event, ctx) => {
			try {
				// 턴이 끝났는데 대기가 남았다(중단 등): pi-bolt는 이 순간 done을 스스로 보내므로 working을 덧쓰지 않는다.
				if (orcaBlocked) {
					orcaBlocked = false;
					if (!builtinStatus) statusOut(encodeProgramStatus("clear"));
				}
				send(TITLE, notificationBody(lastAssistantText(ctx), undefined, labels().done));
			} catch {
				// 알림 실패가 작업을 막으면 안 된다.
			}
		});
		let askCallId: string | undefined;
		pi.on("tool_call", (event) => {
			try {
				if (event.toolName !== "ask_user") return;
				const { askTitle, askBody } = labels();
				const question = taskQuestionText(event.input) ?? askBody;
				askCallId = event.toolCallId;
				orcaBlock(question);
				send(askTitle, notificationBody(question, undefined, askBody));
			} catch {
				// 알림 실패가 작업을 막으면 안 된다.
			}
		});
		const askEnded = (event: { toolCallId?: string }): void => {
			try {
				if (askCallId === undefined || event?.toolCallId !== askCallId) return;
				askCallId = undefined;
				orcaUnblock();
			} catch {
				// 상태 신호 실패가 작업을 막으면 안 된다.
			}
		};
		pi.on("tool_result", askEnded);
		pi.on("tool_execution_end", askEnded);
		// pi-ask-user와 다른 확장이 답을 기다리는 동안 내는 공용 이벤트(pi-ask-user index.ts `herdr:blocked`).
		try {
			const bus = (pi as { events?: { on?: (name: string, fn: (data: unknown) => void) => unknown } }).events;
			bus?.on?.("herdr:blocked", (data: unknown) => {
				try {
					const d = (data ?? {}) as { active?: unknown; label?: unknown };
					if (d.active === true) orcaBlock(typeof d.label === "string" && d.label ? d.label : labels().askBody);
					else if (d.active === false) orcaUnblock();
				} catch {
					// 상태 신호 실패가 작업을 막으면 안 된다.
				}
			});
		} catch {
			// 이벤트 버스가 없는 pi는 tool_call·tool_result만 쓴다.
		}
	};
}

export default function xiegentNotify(pi: ExtensionAPI) {
	notifyExtension()(pi);
}
