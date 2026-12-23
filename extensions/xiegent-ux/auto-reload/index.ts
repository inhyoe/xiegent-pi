/**
 * xiegent-auto-reload: 리드 세션이 답을 마치고 쉬는 순간(agent_settled), 로드 이후 xiegent 코드나
 * ~/.pi/agent 설정이 바뀌었으면 스스로 `/xiegent-reload`를 불러 다시 로드한다(사용자가 /reload를
 * 칠 일을 없앤다). 입력창에 쓰던 글이 있으면 이번엔 건너뛰고 다음 settle에서 다시 본다.
 *
 * 다시 로드 뒤의 알림은 자동 다시 로드였을 때만 1번 띄운다. 표식과 반복 제한 기록은 /reload 사이에
 * 넘어가야 하므로 모듈 변수가 아니라 globalThis[Symbol.for("xiegent.auto-reload.v1")]에 둔다.
 * 끄기: XIEGENT_AUTO_RELOAD=off. 비목표: 의존 패키지 교체처럼 완전 재시작이 필요한 경우.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isOff } from "../../shared/flags.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage, type UiLanguage } from "../../shared/ui-language.ts";

const STATE_SYMBOL = Symbol.for("xiegent.auto-reload.v1");
const COMMAND = "xiegent-reload";
const OFF_FLAG = "XIEGENT_AUTO_RELOAD";
const RELOAD_TEXT = {
	ko: {
		description: "확장, 설정 및 컨텍스트 파일 다시 로드 (xiegent 자동 다시 로드용)",
		notice: "[xiegent] 바뀐 코드·설정을 적용하려고 자동으로 다시 로드했습니다. 끄기: XIEGENT_AUTO_RELOAD=off",
	},
	en: {
		description: "Reload extensions, settings and context files (used by xiegent auto reload)",
		notice: "[xiegent] Automatically reloaded to apply changes to code or settings. To disable: XIEGENT_AUTO_RELOAD=off",
	},
} satisfies Record<UiLanguage, Record<string, string>>;
/** 자동 다시 로드 표식이 유효한 시간: 이 안에 온 session_start{reason:"reload"}만 자동으로 친다. */
const PENDING_WINDOW_MS = 120_000;
/** 같은 프로세스에서 자동 다시 로드 두 번 사이의 최소 간격. */
const MIN_GAP_MS = 60_000;
/** 반복 제한 창과 그 안의 최대 횟수. */
const WINDOW_MS = 10 * 60_000;
const MAX_IN_WINDOW = 3;
/** Longest wait for pi to re-read models.json before a reload (34 to 136 ms measured). */
const MODELS_READ_MS = 5_000;
/** ~/.pi/agent에서 감시하는 파일. 토큰 갱신으로 자주 바뀌는 파일(auth.json 등)은 넣지 않는다. */
export const WATCHED_AGENT_FILES = ["settings.json", "models.json", "mcp.json", "xiegent-task.json", "xiegent-memory.json", "xiegent-clarify.json"];
/**
 * settings.json keys pi 1.11 writes by itself while it runs: /model and thinking-level switches (with the scoped-model
 * addition), start-up records and the device id. A reload needs none of them, so they are left out of the fingerprint.
 */
const PI_WRITTEN_SETTINGS = ["defaultProvider", "defaultModel", "defaultThinkingLevel", "enabledModels", "lastChangelogVersion", "radiusIntroShown", "extensionChangelogVersions", "deviceId"];

export interface AutoReloadState {
	/** 마지막으로 본 코드/설정 지문. */
	fingerprint: string | null;
	/** 자동 다시 로드한 시각들(오래된 것부터). */
	reloads: number[];
	/** 자동 다시 로드를 요청한 시각(새 사본이 알림 1번을 띄우고 지운다). */
	pendingAt: number | null;
	/** 다른 하위(portable-env)가 지금 다시 로드를 요청했는지(다음 settle에서 지문과 무관하게 소비한다). */
	forced: boolean;
	/** 이 프로세스에서 auto-reload 핸들러가 등록돼 있는지(요청 API가 이 값으로 성공 여부를 정한다). */
	registered: boolean;
	/**
	 * 지금 다시 로드할 때면 `/xiegent-reload`를 보내고 true. 같은 settle에 후속 메시지를 보내는 continue가 자기 메시지보다
	 * 먼저 부른다(continue가 양보, 2026-12-05 사용자 결정): settled에서 보낸 메시지는 보낸 순서대로 처리돼 reload가 먼저 돈다.
	 */
	sendIfDue?: (ctx: unknown) => boolean;
	/** `/xiegent-reload`를 보냈지만 session_start{reason:"reload"}로 확인되지 않았다: 다음 settle이 지문과 무관하게 다시 보낸다. */
	unconfirmed?: boolean;
	/**
	 * continue가 이번 settle에서 대신 보냈다: 같은 settle에서 뒤에 한 번 도는 자기 settle 핸들러가 이 표식을 지우고 건너뛴다
	 * (앞 핸들러가 오래 걸려 간격이 풀려도 두 번 보내지 않는다).
	 */
	externalSent?: boolean;
	/** 기준 지문을 잡은 모듈 평가(MODULE_ID). 같은 모듈을 재사용하는 /new·resume·fork는 기준을 덮어쓰지 않는다. */
	baselineModule?: symbol;
}

/** 이 모듈이 평가될 때마다 새로 생긴다(진짜 다시 로드나 ?copy= 사본). pi-bolt가 같은 폴더 세션 전환에서 모듈을 재사용하면 그대로다. */
const MODULE_ID = Symbol("xiegent.auto-reload.module");

export interface AutoReloadDeps {
	/** xiegent 저장소 루트(기본: 이 파일에서 세 단계 위). */
	codeDir?: string;
	/** pi 에이전트 설정 폴더(기본: PI_CODING_AGENT_DIR 또는 ~/.pi/agent). */
	agentDir?: string;
	now?: () => number;
	/** 파일 mtimeMs와 크기, 없거나 읽을 수 없으면 undefined. */
	stat?: (file: string) => { mtimeMs: number; size: number } | undefined;
	/** 공유 상태(기본: globalThis 칸). */
	state?: AutoReloadState;
	env?: NodeJS.ProcessEnv;
	/** Default MODELS_READ_MS. */
	modelsReadMs?: number;
}

/** 손상된 칸(다른 판·이상한 값)도 제자리에서 고쳐 쓴다. */
export function getAutoReloadState(store: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): AutoReloadState {
	const raw = store[STATE_SYMBOL];
	const valid = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	if (!valid(raw)) {
		const created: AutoReloadState = { fingerprint: null, reloads: [], pendingAt: null, forced: false, registered: false };
		store[STATE_SYMBOL] = created;
		return created;
	}
	if (raw.fingerprint !== null && typeof raw.fingerprint !== "string") raw.fingerprint = null;
	const reloads = Array.isArray(raw.reloads) ? raw.reloads.filter((x): x is number => typeof x === "number" && Number.isFinite(x)) : [];
	raw.reloads = reloads;
	if (raw.pendingAt !== null && typeof raw.pendingAt !== "number") raw.pendingAt = null;
	if (typeof raw.forced !== "boolean") raw.forced = false;
	if (typeof raw.registered !== "boolean") raw.registered = false;
	if (raw.sendIfDue !== undefined && typeof raw.sendIfDue !== "function") delete raw.sendIfDue;
	if (raw.unconfirmed !== undefined && typeof raw.unconfirmed !== "boolean") delete raw.unconfirmed;
	if (raw.externalSent !== undefined && typeof raw.externalSent !== "boolean") delete raw.externalSent;
	if (raw.baselineModule !== undefined && typeof raw.baselineModule !== "symbol") delete raw.baselineModule;
	return raw as unknown as AutoReloadState;
}

/**
 *다른 하위(portable-env)가 다음 settle에 다시 로드를 요청한다. 이 프로세스에 auto-reload 핸들러가
 * 등록돼 있을 때만(리드 세션이고 XIEGENT_AUTO_RELOAD가 꺼지지 않았을 때) true를 돌려준다.
 */
export function requestAutoReload(store: Record<symbol, unknown> = globalThis as Record<symbol, unknown>): boolean {
	try {
		const state = getAutoReloadState(store);
		if (state.registered !== true) return false;
		state.forced = true;
		return true;
	} catch {
		return false;
	}
}

/** extensions/ 아래 .ts 파일 전부(읽을 수 없는 디렉터리는 건너뛴다). */
function listCodeFiles(codeDir: string): string[] {
	const out: string[] = [];
	const walk = (dir: string): void => {
		let entries: fs.Dirent[];
		try {
			entries = fs.readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			const p = path.join(dir, entry.name);
			if (entry.isDirectory()) walk(p);
			else if (entry.isFile() && entry.name.endsWith(".ts")) out.push(p);
		}
	};
	walk(path.join(codeDir, "extensions"));
	out.push(path.join(codeDir, "package.json"));
	return out;
}

function resolveDeps(deps: AutoReloadDeps): Required<Omit<AutoReloadDeps, "state">> & { state?: AutoReloadState } {
	const codeDir = deps.codeDir ?? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
	const agentDir =
		deps.agentDir ??
		((deps.env ?? process.env).PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"));
	return {
		codeDir,
		agentDir,
		now: deps.now ?? (() => Date.now()),
		stat:
			deps.stat ??
			((file: string) => {
				try {
					return fs.statSync(file);
				} catch {
					return undefined;
				}
			}),
		env: deps.env ?? process.env,
		modelsReadMs: deps.modelsReadMs ?? MODELS_READ_MS,
		state: deps.state,
	};
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Last content read per settings.json path, with the mtime and size it was read at. */
const settingsRead = new Map<string, { mtimeMs: number; size: number; content: string | null }>();

/**
 * settings.json counts by its content without PI_WRITTEN_SETTINGS, with keys sorted so order and formatting do not
 * count. It is read only when its mtime or size moved, which keeps a settle at one stat per file. pi writes it in
 * place, so a file that cannot be read or parsed keeps the last content read until it can be read again.
 */
function settingsContent(file: string, mtimeMs: number, size: number): string | null {
	const last = settingsRead.get(file);
	if (last !== undefined && last.mtimeMs === mtimeMs && last.size === size) return last.content;
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
		if (isRecord(parsed)) for (const key of PI_WRITTEN_SETTINGS) delete parsed[key];
		const content = JSON.stringify(parsed, (_key, value: unknown) =>
			isRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
		settingsRead.set(file, { mtimeMs, size, content });
		return content;
	} catch {
		return last?.content ?? null;
	}
}

/** Sort paths, not timestamps: swapping times or renaming a file is a change. Read each path once. */
export function currentFingerprint(deps: AutoReloadDeps = {}): string {
	const { codeDir, agentDir, stat } = resolveDeps(deps);
	const files = listCodeFiles(codeDir);
	for (const name of WATCHED_AGENT_FILES) files.push(path.join(agentDir, name));
	const settings = path.join(agentDir, "settings.json");
	return JSON.stringify(files.sort().map(file => {
		try {
			const found = stat(file);
			if (found === undefined || !Number.isFinite(found.mtimeMs)) return [file, null];
			return [file, file === settings ? settingsContent(file, found.mtimeMs, found.size) : found.mtimeMs];
		} catch {
			return [file, null];
		}
	}));
}

/** 입력창에 공백 아닌 글이 있는지(읽기 실패는 "없음"으로 본다). */
function editorHasText(ctx: any): boolean {
	try {
		const text = ctx?.ui?.getEditorText?.();
		return typeof text === "string" && text.trim().length > 0;
	} catch {
		return false;
	}
}

/** 순수 시험용 진입점: 감시 경로·시계·stat을 인자로 받는다. */
export function createAutoReload(deps: AutoReloadDeps = {}): (pi: ExtensionAPI) => void {
	return (pi: ExtensionAPI): void => {
		const resolved = resolveDeps(deps);
		// 자식 세션과 끈 상태에서는 명령·핸들러를 아예 등록하지 않는다(xiegent-ux의 다른 리드 전용 하위와 같은 모양).
		if (taskDepth(resolved.env) !== 0 || isOff(OFF_FLAG, resolved.env)) {
			// 이 로드에는 핸들러가 없다: 앞 로드의 등록 표식이 남아 요청이 true를 돌려주지 않게 한다.
			try {
				const off = deps.state ?? getAutoReloadState();
				off.registered = false;
				delete off.sendIfDue;
			} catch {
				/* 표식 실패는 로드를 막지 않는다 */
			}
			return;
		}
		const state = deps.state ?? getAutoReloadState();
		// 이 프로세스에서 핸들러가 등록됐음을 공유 칸에 남긴다(새 사본이므로 이전 요청 표식은 지운다).
		state.registered = true;
		state.forced = false;
		delete state.externalSent;

		pi.registerCommand(COMMAND, {
			get description() { return RELOAD_TEXT[getUiLanguage(resolved.agentDir)].description; },
			handler: async (_args: string, ctx: any) => {
				// A reload picks the session's model again before pi has re-read models.json, so an edit there would
				// reach this session only with the next reload. Read the file first. The signal does not stop pi's read
				// of the file itself, so the wait ends with it separately.
				const signal = AbortSignal.timeout(resolved.modelsReadMs);
				const limit = new Promise((done) => signal.addEventListener("abort", done, { once: true }));
				try {
					await Promise.race([ctx.modelRegistry.refresh({ allowNetwork: false, signal }), limit]);
				} catch {
					/* the reload itself still runs */
				}
				await ctx.reload();
			},
		});

		// continue/lead-429 may check before our own settle handler. Share only the disk snapshot;
		// editor, cooldown and pending requests must still be checked at the point of sending.
		let settleFingerprint: string | undefined;
		pi.on("session_start", (event: any, ctx: any) => {
			settleFingerprint = undefined;
			try {
				if (ctx?.hasUI !== true) return;
				// 요청 표식은 여기서 지우지 않는다: 같은 그룹의 portable-env가 이 핸들러보다 먼저 돌고 그 비동기 단계가
				// 이 session_start보다 먼저 요청할 수 있다. 지난 로드의 요청은 새 사본 factory가, 충족된 요청은 보낸 뒤 settle이 지운다.
				const reason = event && typeof event === "object" ? event.reason : undefined;
				const now = resolved.now();
				// 기준과 확인 표식을 알림보다 먼저 둔다: 알림이 실패해도 성공한 다시 로드를 같은 변화로 다시 보내지 않는다.
				// 기준은 모듈이 새로 평가된 뒤에만 다시 잡는다: pi-bolt는 같은 폴더의 new·resume·fork에서 불러 둔 모듈을 재사용하므로(#5905)
				// 그때 디스크 현재값으로 덮으면 옛 코드가 계속 돈다.
				if (reason === "reload" || state.fingerprint === null || state.baselineModule !== MODULE_ID) {
					state.fingerprint = currentFingerprint({ ...deps, env: resolved.env });
					state.baselineModule = MODULE_ID;
				}
				state.unconfirmed = false;
				const notify = reason === "reload" && state.pendingAt !== null && now - state.pendingAt <= PENDING_WINDOW_MS;
				if (notify || reason !== "reload") state.pendingAt = null;
				if (notify) {
					try {
						ctx.ui.notify(RELOAD_TEXT[getUiLanguage(resolved.agentDir)].notice, "info");
					} catch {
						/* 알림 실패는 다시 로드 확인을 되돌리지 않는다 */
					}
				}
			} catch {
				/* 다시 로드 표식은 세션을 막지 않는다 */
			}
		});

		const sendIfDue = (ctx: any): boolean => {
			try {
				if (ctx?.hasUI !== true) return false;
				const fingerprint = (settleFingerprint ??= currentFingerprint({ ...deps, env: resolved.env }));
				// 다른 하위의 요청이나 확인 안 된 지난 전송이 있으면 지문이 같아도 다시 로드한다(미루거나 막히면 표식을 남긴다).
				const forced = state.forced === true || state.unconfirmed === true;
				if (state.fingerprint === null) {
					state.fingerprint = fingerprint;
					state.baselineModule = MODULE_ID;
					if (!forced) return false;
				}
				if (!forced && fingerprint === state.fingerprint) return false;
				// 입력창에 쓰던 글이 있으면 이번엔 미루고 기준을 그대로 둬 다음 settle에서 다시 본다.
				if (editorHasText(ctx)) return false;

				const now = resolved.now();
				state.reloads = state.reloads.filter((at) => now - at < WINDOW_MS);
				if (state.reloads.length >= MAX_IN_WINDOW) return false;
				const last = state.reloads[state.reloads.length - 1];
				if (last !== undefined && now - last < MIN_GAP_MS) return false;

				state.forced = false;
				state.unconfirmed = true;
				state.reloads.push(now);
				// 지문은 여기서 확정하지 않는다: 다시 로드가 실제로 일어나면 session_start{reason:"reload"}가 새 값을 잡고,
				// 바쁜 때 와서 거절되면 다음 settle이 같은 변화를 다시 보고 다시 보낸다(2026-12-05: pull 뒤 새 코드가 안 올라옴).
				state.pendingAt = now;
				// expandPromptTemplates: the text runs as the command instead of reaching the model (pi-bolt docs/extensions.md:1575).
				pi.sendUserMessage(`/${COMMAND}`, { expandPromptTemplates: true });
				return true;
			} catch {
				/* 자동 다시 로드는 작업을 막지 않는다 */
				return false;
			}
		};
		// continue가 부르는 입구: 보냈으면 같은 settle의 자기 핸들러가 건너뛰도록 표식을 남긴다.
		const sendForOther = (ctx: unknown): boolean => {
			const sent = sendIfDue(ctx);
			if (sent) state.externalSent = true;
			return sent;
		};
		state.sendIfDue = sendForOther;
		// 이 로드가 끝나면 자기 함수를 지운다: 다음 로드에서 이 묶음이 빠지면 continue가 옛 사본을 부르지 않는다(새 사본이 먼저 넣은 함수는 두다).
		pi.on("session_shutdown", () => {
			try {
				if (state.sendIfDue === sendForOther) delete state.sendIfDue;
			} catch {
				/* 정리 실패는 종료를 막지 않는다 */
			}
		});

		// 대리 전송 표식은 그 settle 하나에만 쓴다: 모든 settle 앞에는 agent_end가 있어(pi-bolt docs/extensions.md:336) 여기서 지우면
		// 핸들러 순서가 바뀌어(auto-reload가 먼저) 남은 표식이 다음 settle의 재시도를 막지 않는다.
		pi.on("agent_end", () => {
			settleFingerprint = undefined;
			state.externalSent = false;
		});

		pi.on("agent_settled", (_event: any, ctx: any) => {
			// continue가 이미 이 settle에서 보냈다(그 핸들러가 이 핸들러보다 먼저 돈다): 표식만 지우고 끝낸다.
			if (state.externalSent === true) state.externalSent = false;
			else sendIfDue(ctx);
			settleFingerprint = undefined;
		});
	};
}

export default (pi: ExtensionAPI): void => createAutoReload()(pi);
