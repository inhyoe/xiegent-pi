/**
 * 공용 Colab 클라이언트 (design §4.1, §4.2, §4.6): reads `$CSEARCH_HOME/colab_session.json`
 * (a csearch-managed file, partly trusted), talks to the loopback Colab tunnel only, and owns
 * the cross-extension `onColabOnline` bus. No pi imports: every extension (and every test)
 * shares one copy through the `globalThis` symbol slot.
 *
 * Invariants: a non-loopback `base_url`, a missing/broken/oversized session file and a
 * control-character `api_key` all mean "Colab is off" (no network request at all), and the
 * `api_key` never reaches a return value, an error string or a log line. One exception (#229):
 * the status line's `checkHealth({ allowBrowserTunnel: true })` may send `GET /health` to a
 * `kind: "browser"` trycloudflare session, and shadow-mode Jev may send one `POST /v1/judge` there through
 * `postBrowserJudge`; every other judge call, embeddings and the online bus stay loopback-only.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { UiLanguage } from "./ui-language.ts";

export const COLAB_SESSION_FILE = "colab_session.json";
/** Other csearch sessions (`<name>.json`, same keys as the default file) live here, next to the default file. */
export const COLAB_SESSIONS_DIR = "sessions";
export const COLAB_MAX_OTHER_SESSIONS = 3;
/** Bound discovery separately: malformed files and copies of the main session do not count towards the three probes. */
const COLAB_MAX_SESSION_ENTRIES = 128;
/** What may reach the status line from a session file: an allow-list, never the raw value (`gpu`, `session_name`). */
const COLAB_GPU_RE = /^[A-Za-z0-9-]{1,16}$/;
const COLAB_SESSION_NAME_RE = /^[A-Za-z0-9_-]{1,32}$/;
export const COLAB_DEFAULT_PORT = 8091;
export const COLAB_DEFAULT_IDLE_STOP_MIN = 45;
export const COLAB_MAX_SESSION_BYTES = 64 * 1024;
export const COLAB_HEALTH_TIMEOUT_MS = 1500;
export const COLAB_JUDGE_TIMEOUT_MS = 3000;
/** A browser runtime answers through a Cloudflare quick tunnel, so its shadow judge gets a longer budget. */
export const COLAB_BROWSER_JUDGE_TIMEOUT_MS = 5000;
const COLAB_BROWSER_JUDGE_MAX_BYTES = 64 * 1024;
const COLAB_BROWSER_MODEL_RE = /^[A-Za-z0-9._\/-]{1,100}$/;
export const COLAB_EMBEDDINGS_TIMEOUT_MS = 15000;
export const COLAB_STATUS_KEY = "colab-gpu";
/** K3 CU keys as validated numbers/ISO time, shared by the session and the health result. */
export interface ColabCuInfo {
	cuBalance?: number;
	cuRatePerHour?: number;
	cuCheckedAt?: string;
}

// Keep wording separate from health checks: a failed tunnel is not proof that billing stopped.
// Both platforms fall back to Jev; pi has a clickable widget while agy uses /colab-gpu.
const COLAB_LINE_WORDING = {
	ko: {
		online: "켜짐",
		idle: (min: number) => `유휴 반납까지 ${min}분`,
		estimate: (cu: number) => `CU 약 ${cu}`,
		off: "GPU 연결 안 됨 · 판정 Jev, 검색 로컬",
		blocked: "GPU 연결 막힘 · colab down 후 up 필요",
		starting: "GPU 켜는 중…", stopping: "GPU 끄는 중…",
		browser: "브라우저 런타임", noAutoRelease: "자동 반납 없음",
		released: (min: number) => `GPU 반납됨(${min}분 유휴)`,
		piHint: " · csearch up으로 켜기", agyHint: " — 켜려면 /colab-gpu",
	},
	en: {
		online: "online",
		idle: (min: number) => `idle release in ${min} min`,
		estimate: (cu: number) => `~${cu} CU`,
		off: "GPU disconnected · Jev checks, local search",
		blocked: "GPU connection blocked · run colab down, then up",
		starting: "GPU starting…", stopping: "GPU stopping…",
		browser: "browser runtime", noAutoRelease: "no auto release",
		released: (min: number) => `GPU released (${min} min idle)`,
		piHint: " · start with csearch up", agyHint: " — start with /colab-gpu",
	},
} satisfies Record<UiLanguage, Record<string, string | ((value: number) => string)>>;

/** The ` · CU 약 {est} ({rate}/h)` suffix, or "" when any K3 value is missing or invalid (design R8). */
function colabCuSuffix(cu: ColabCuInfo | undefined, nowMs: number, language: UiLanguage): string {
	if (!cu) return "";
	const { cuBalance, cuRatePerHour, cuCheckedAt } = cu;
	if (typeof cuBalance !== "number" || !Number.isFinite(cuBalance) || cuBalance < 0) return "";
	if (typeof cuRatePerHour !== "number" || !Number.isFinite(cuRatePerHour) || cuRatePerHour < 0) return "";
	if (typeof cuCheckedAt !== "string") return "";
	const checkedMs = Date.parse(cuCheckedAt);
	if (!Number.isFinite(checkedMs) || !Number.isFinite(nowMs)) return "";
	const elapsedHours = Math.max(0, (nowMs - checkedMs) / 3600_000);
	const est = Math.round(Math.max(0, cuBalance - cuRatePerHour * elapsedHours));
	return ` · ${COLAB_LINE_WORDING[language].estimate(est)} (${cuRatePerHour}/h)`;
}

/** A live session other than the default one, as the line names it: `A100(evalgpu)`, or `evalgpu` without a gpu. */
export interface ColabOtherSession {
	name: string;
	gpu?: string;
}

/** `GPU: A100 켜짐 + L4(evalgpu)`: gpu and session names come only through their allow-list regexes, so a broken value is left out. */
function colabOnPrefix(extra: { gpu?: unknown; others?: unknown } | undefined, language: UiLanguage): string {
	const gpu = typeof extra?.gpu === "string" && COLAB_GPU_RE.test(extra.gpu) ? extra.gpu : undefined;
	const others: string[] = [];
	if (Array.isArray(extra?.others)) {
		for (const o of extra.others as Partial<Record<string, unknown>>[]) {
			if (others.length >= COLAB_MAX_OTHER_SESSIONS) break;
			if (!o || typeof o.name !== "string" || !COLAB_SESSION_NAME_RE.test(o.name)) continue;
			const otherGpu = typeof o.gpu === "string" && COLAB_GPU_RE.test(o.gpu) ? o.gpu : undefined;
			others.push(otherGpu ? `${otherGpu}(${o.name})` : o.name);
		}
	}
	return `${gpu ? `GPU: ${gpu}` : "GPU"} ${COLAB_LINE_WORDING[language].online}${others.map((o) => ` + ${o}`).join("")}`;
}

export const COLAB_ONLINE_TEXT = (
	remainingMin: number,
	cu?: ColabCuInfo,
	nowMs: number = Date.now(),
	extra?: { gpu?: string; others?: ColabOtherSession[] },
	language: UiLanguage = "ko",
): string => `${colabOnPrefix(extra, language)} · ${COLAB_LINE_WORDING[language].idle(remainingMin)}${colabCuSuffix(cu, nowMs, language)}`;
// The status line only sees whether the loopback tunnel answers, not whether the Colab runtime
// is running (it can be on and billing behind a dead tunnel), so the failure text says "연결 안 됨".
export const COLAB_OFFLINE_TEXT = COLAB_LINE_WORDING.ko.off;
/** csearch writes this `tunnel_error` when ssh exits with `Already-active SSH session (HTTP 429)`. */
export const COLAB_TUNNEL_ERROR_ALREADY_ACTIVE = "ssh-429-already-active";
/** Only a new runtime clears Colab's stale ssh slot, so the line names the fix. */
export const COLAB_BLOCKED_TEXT = COLAB_LINE_WORDING.ko.blocked;
/** The last successful health says the idle-return point has passed: the runtime was released (R8). */
export const COLAB_RELEASED_TEXT = (idleStopMin: number): string => COLAB_LINE_WORDING.ko.released(idleStopMin) + COLAB_LINE_WORDING.ko.piHint;

/** Loopback hosts a Colab tunnel may bind to (Colab terms: no remote proxy, no public exposure). */
export const COLAB_LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/** A validated session file, without the raw JSON. */
export interface ColabSession extends ColabCuInfo {
	baseUrl: string;
	apiKey: string;
	idleStopMin: number;
	browser?: true;
	/** csearch's `gpu` (`^[A-Za-z0-9-]{1,16}$`), absent when missing or malformed. */
	gpu?: string;
	/** csearch's `session_name` (`^[A-Za-z0-9_-]{1,32}$`), absent when missing or malformed. */
	sessionName?: string;
	updatedAt?: string;
	/** csearch's last tunnel failure code (`^[a-z0-9-]{1,64}$`), absent once a tunnel succeeded. */
	tunnelError?: string;
}

export type ColabFailureReason =
	| "missing-file"
	| "unreadable"
	| "too-large"
	| "bad-json"
	| "bad-base-url"
	| "non-loopback-host"
	| "bad-api-key"
	| "http-error"
	| "network"
	| "timeout"
	| "bad-json-response"
	| "not-default-home";

export type ColabLoadResult = { ok: true; session: ColabSession } | { ok: false; reason: ColabFailureReason };

export interface ColabHealthOk extends ColabCuInfo {
	ok: true;
	gpu?: string;
	/** Live non-default sessions; the caller adds them (`checkOtherColabSessions`), `checkHealth` never sets it. */
	others?: ColabOtherSession[];
	idleSeconds: number;
	idleStopMin: number;
	remainingMin: number;
	atMs: number;
}

/** What the status line remembers from the last successful health in this process (R8). */
export interface ColabLastOk {
	atMs: number;
	idleSeconds: number;
	idleStopMin: number;
	browser?: true;
}

/** A browser runtime answered `/health`; idle numbers are present only with a watchdog. */
export interface ColabBrowserHealthOk extends ColabCuInfo {
	ok: true;
	browser: true;
	atMs: number;
	gpu?: string;
	idle?: { idleSeconds: number; idleStopMin: number; remainingMin: number };
}

export type ColabHealthResult =
	| ColabHealthOk
	| ColabBrowserHealthOk
	| { ok: false; reason: ColabFailureReason; error?: string; browser?: true; idleStopMin?: number };

export type ColabJsonResult =
	| { ok: true; body: Record<string, unknown> }
	| { ok: false; reason: ColabFailureReason; error?: string };

/** Test seams: every network/clock/file-location input is an argument, never an environment variable. */
export interface ColabClientOptions {
	csearchHome?: string;
	fetch?: typeof fetch;
	now?: () => number;
	timeoutMs?: number;
	/** Pre-loaded session (skips the file read); the status line passes nothing so each request re-reads the file. */
	session?: ColabSession;
}

/** `csearchHome` argument wins, then `CSEARCH_HOME`, then `~/.csearch` (design §4.1). */
export function resolveCsearchHome(csearchHome?: string): string {
	if (typeof csearchHome === "string" && csearchHome.trim() !== "") return csearchHome;
	const envHome = process.env.CSEARCH_HOME;
	if (typeof envHome === "string" && envHome.trim() !== "") return envHome;
	return path.join(os.homedir(), ".csearch");
}

export function colabSessionPath(csearchHome?: string): string {
	return path.join(resolveCsearchHome(csearchHome), COLAB_SESSION_FILE);
}

/** Whether the status line has anything to show at all: no session file, no badge (design R2.1). */
export function colabSessionFileExists(csearchHome?: string): boolean {
	try {
		return fs.statSync(colabSessionPath(csearchHome), { throwIfNoEntry: false })?.isFile() === true;
	} catch {
		return false;
	}
}

/** `http(s)://` + a loopback host, with no userinfo (which would let a URL smuggle a foreign authority). */
export function isLoopbackBaseUrl(baseUrl: unknown): boolean {
	if (typeof baseUrl !== "string") return false;
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return false;
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return false;
	if (url.username !== "" || url.password !== "") return false;
	return COLAB_LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
}

const BROWSER_TUNNEL_SUFFIX = ".trycloudflare.com";
const BROWSER_TUNNEL_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

/** `https://<name>.trycloudflare.com[/]` and nothing else: csearch `_trycloudflare_base_url` (csearch.py:7930-7945), #229. */
export function isBrowserTunnelBaseUrl(baseUrl: unknown): boolean {
	if (typeof baseUrl !== "string" || baseUrl !== baseUrl.trim() || !/^[\x00-\x7f]*$/.test(baseUrl)) return false;
	let url: URL;
	try {
		url = new URL(baseUrl);
	} catch {
		return false;
	}
	if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash || url.pathname !== "/") return false;
	const host = url.hostname;
	const lower = baseUrl.toLowerCase();
	if (lower !== `https://${host}` && lower !== `https://${host}/`) return false;
	if (host.length > 253 || !host.endsWith(BROWSER_TUNNEL_SUFFIX)) return false;
	const name = host.slice(0, -BROWSER_TUNNEL_SUFFIX.length);
	return name !== "" && name.split(".").every((label) => BROWSER_TUNNEL_LABEL_RE.test(label) && !label.startsWith("xn--"));
}

/** True when the string has a NUL, a newline or any other C0/DEL control character. */
function hasControlChar(value: string): boolean {
	for (let i = 0; i < value.length; i++) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** `api_key` must be a non-empty string without NUL, newlines or other control characters. */
function validApiKey(value: unknown): value is string {
	if (typeof value !== "string" || value.trim() === "") return false;
	return !hasControlChar(value);
}

/** Removes the key and control characters from any text that leaves this module. */
export function scrubColabText(text: string, apiKey?: string, maxChars = 200): string {
	const withoutKey = apiKey ? text.split(apiKey).join("[redacted]") : text;
	let out = "";
	for (const ch of withoutKey) out += ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f ? " " : ch;
	return out.trim().slice(0, maxChars);
}

/**
 * Reads and validates `colab_session.json`. Never throws: a missing, oversized, broken or
 * non-loopback session is `{ ok: false, reason }` and the caller treats Colab as off.
 */
export function loadColabSession(opts: { csearchHome?: string } = {}): ColabLoadResult {
	return loadColabSessionFile(colabSessionPath(opts.csearchHome));
}

/** The validation of `loadColabSession` for any session file (the default one or one in `sessions/`). */
function loadColabSessionFile(file: string): ColabLoadResult {
	const read = readColabSessionRecord(file);
	return read.ok ? colabSessionFromRecord(read.rec) : read;
}

/** A `kind: "browser"` session as the status line reads it: never handed to judge, embeddings or the bus. */
interface ColabBrowserSession extends ColabCuInfo {
	baseUrl: string;
	apiKey: string;
	idleStopMin: number;
	gpu?: string;
	sessionName?: string;
}

type ColabStatusLoadResult = ColabLoadResult | { ok: true; browser: true; session: ColabBrowserSession };

const BROWSER_KEY_SHAPE = /^[A-Za-z0-9_-]{24,256}$/;

/** `loadColabSessionFile`, except a `kind: "browser"` trycloudflare session whose host does not hold the key is accepted (#229). */
function loadColabStatusSession(file: string): ColabStatusLoadResult {
	const read = readColabSessionRecord(file);
	return read.ok ? colabStatusSessionFromRecord(read.rec) : read;
}

function colabStatusSessionFromRecord(rec: Record<string, unknown>): ColabStatusLoadResult {
	if (isLoopbackBaseUrl(rec.base_url) || rec.kind !== "browser" || !isBrowserTunnelBaseUrl(rec.base_url)) return colabSessionFromRecord(rec);
	if (!validApiKey(rec.api_key)) return { ok: false, reason: "bad-api-key" };
	// Only csearch's own key shape (`secrets.token_urlsafe(24)`) is sent over a public tunnel. 24+ characters of
	// [A-Za-z0-9_-] cannot appear in the fixed wording, a gpu label (16 max), a printed number or a scrubbed error
	// (control characters become spaces), so no text this module returns can hold it.
	if (!BROWSER_KEY_SHAPE.test(rec.api_key)) return { ok: false, reason: "bad-api-key" };
	const key = rec.api_key.toLowerCase();
	if (String(rec.base_url).toLowerCase().includes(key)) return { ok: false, reason: "non-loopback-host" };
	const clean = (v: unknown, re: RegExp): string | undefined =>
		typeof v === "string" && re.test(v) && !v.toLowerCase().includes(key) ? v : undefined;
	const gpu = clean(rec.gpu, COLAB_GPU_RE);
	const sessionName = clean(rec.session_name, COLAB_SESSION_NAME_RE);
	const cu = colabCuFromRecord(rec);
	if (cu.cuCheckedAt?.toLowerCase().includes(key)) delete cu.cuCheckedAt;
	// A numeric-looking key can equal a CU number, which the line prints as-is.
	if (cu.cuBalance !== undefined && String(cu.cuBalance).toLowerCase().includes(key)) delete cu.cuBalance;
	if (cu.cuRatePerHour !== undefined && String(cu.cuRatePerHour).toLowerCase().includes(key)) delete cu.cuRatePerHour;
	return {
		ok: true,
		browser: true,
		session: {
			baseUrl: `https://${new URL(String(rec.base_url)).host}`,
			apiKey: rec.api_key,
			idleStopMin: browserIdleStopMin(rec.idle_stop_min),
			...(gpu ? { gpu } : {}),
			...(sessionName ? { sessionName } : {}),
			...cu,
		},
	};
}

function colabCuFromRecord(rec: Record<string, unknown>): ColabCuInfo {
	const cuNumber = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined);
	const cuBalance = cuNumber(rec.cu_balance);
	const cuRatePerHour = cuNumber(rec.cu_rate_per_hour);
	const cuCheckedAt =
		typeof rec.cu_checked_at === "string" && Number.isFinite(Date.parse(rec.cu_checked_at)) ? rec.cu_checked_at : undefined;
	return {
		...(cuBalance !== undefined ? { cuBalance } : {}),
		...(cuRatePerHour !== undefined ? { cuRatePerHour } : {}),
		...(cuCheckedAt ? { cuCheckedAt } : {}),
	};
}

/** The size-bounded read and JSON-object check shared by both session loaders. */
function readColabSessionRecord(file: string): { ok: true; rec: Record<string, unknown> } | { ok: false; reason: ColabFailureReason } {
	let size: number;
	try {
		const st = fs.statSync(file, { throwIfNoEntry: false });
		if (!st || !st.isFile()) return { ok: false, reason: "missing-file" };
		size = st.size;
	} catch {
		return { ok: false, reason: "unreadable" };
	}
	if (size > COLAB_MAX_SESSION_BYTES) return { ok: false, reason: "too-large" };
	let raw: unknown;
	try {
		// Bound the read itself too: a session can be replaced between stat and open.
		const fd = fs.openSync(file, "r");
		try {
			const bytes = Buffer.allocUnsafe(size);
			if (fs.fstatSync(fd).size !== size || fs.readSync(fd, bytes, 0, size, 0) !== size) return { ok: false, reason: "unreadable" };
			raw = JSON.parse(bytes.toString("utf8"));
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		return { ok: false, reason: "bad-json" };
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, reason: "bad-json" };
	return { ok: true, rec: raw as Record<string, unknown> };
}

function browserIdleStopMin(value: unknown): number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/** The loopback-only field validation of `loadColabSession`. */
function colabSessionFromRecord(rec: Record<string, unknown>): ColabLoadResult {
	if (!isLoopbackBaseUrl(rec.base_url)) {
		return { ok: false, reason: typeof rec.base_url === "string" ? "non-loopback-host" : "bad-base-url" };
	}
	if (!validApiKey(rec.api_key)) return { ok: false, reason: "bad-api-key" };
	const browser = rec.kind === "browser";
	const idleRaw = rec.idle_stop_min;
	const idleStopMin = browser ? browserIdleStopMin(idleRaw)
		: typeof idleRaw === "number" && Number.isFinite(idleRaw) && idleRaw > 0 ? idleRaw : COLAB_DEFAULT_IDLE_STOP_MIN;
	const updatedAt = typeof rec.updated_at === "string" ? rec.updated_at : undefined;
	// A misplaced credential can itself match the label regexes.
	const gpu = typeof rec.gpu === "string" && COLAB_GPU_RE.test(rec.gpu) && !rec.gpu.includes(rec.api_key) ? rec.gpu : undefined;
	const sessionName = typeof rec.session_name === "string" && COLAB_SESSION_NAME_RE.test(rec.session_name) && !rec.session_name.includes(rec.api_key) ? rec.session_name : undefined;
	const tunnelError = typeof rec.tunnel_error === "string" && /^[a-z0-9-]{1,64}$/.test(rec.tunnel_error) ? rec.tunnel_error : undefined;
	return {
		ok: true,
		session: {
			baseUrl: String(rec.base_url).replace(/\/+$/, ""),
			apiKey: rec.api_key,
			idleStopMin,
			...(browser ? { browser: true } : {}),
			...(gpu ? { gpu } : {}),
			...(sessionName ? { sessionName } : {}),
			...(updatedAt ? { updatedAt } : {}),
			...(tunnelError ? { tunnelError } : {}),
			...colabCuFromRecord(rec),
		},
	};
}

// ---- one GPU status line for pi and agy (U1) ----

/** Where the line is shown: pi's footer status (`ctx.ui.setStatus`) or agy's bottom `statusLine` command. */
export type ColabStatusPlatform = "pi" | "agy";

/**
 * What one GPU status line shows: `on` or `on-browser` with health numbers when available; `off`,
 * `blocked` or `released` with the idle limit; and `starting` or `stopping` while a user-started
 * `csearch up` / `down` runs (with its pid when known). A new state is a new member
 * here and a new branch in `colabStatusLine`; until a caller's copy has it, it reads as `off`.
 */
export type ColabLineStatus =
	| ({ state: "on"; remainingMin: number; nowMs?: number; gpu?: string; others?: ColabOtherSession[] } & ColabCuInfo)
	| ({ state: "on-browser"; remainingMin?: number; gpu?: string; nowMs?: number } & ColabCuInfo)
	| { state: "off" }
	| { state: "blocked" }
	| { state: "released"; idleStopMin: number }
	| { state: "starting"; pid?: number }
	| { state: "stopping"; pid?: number };

/** The failure states only, as `colabFailureStatus` reads them from the session file and the last success. */
export type ColabFailureStatus = Extract<ColabLineStatus, { state: "off" | "blocked" | "released" }>;

/**
 * The GPU status line for one platform (U1). The same state gives the same text on pi and agy
 * except for the turn-on hint. By default, pi's Korean lines are exactly
 * `COLAB_ONLINE_TEXT`, `COLAB_OFFLINE_TEXT`, `COLAB_BLOCKED_TEXT` and `COLAB_RELEASED_TEXT`.
 *
 * `starting` and `stopping` read the same on both platforms too.
 *
 * Hook code passes plain objects, so the status is checked at run time and never throws: an unknown
 * state, or `released` without a positive finite idle limit, reads as `off` (like every other broken
 * input in this module), `on` without finite minutes drops the minutes, and a pid that is not a
 * positive safe integer is left out. An unknown platform is a caller bug and throws a `TypeError`.
 */
export function colabStatusLine(status: ColabLineStatus, opts: { platform: ColabStatusPlatform; language?: UiLanguage }): string {
	const platform: unknown = opts && typeof opts === "object" ? opts.platform : undefined;
	if (platform !== "pi" && platform !== "agy") throw new TypeError('colabStatusLine: platform must be "pi" or "agy"');
	const language = opts.language === "en" ? "en" : "ko";
	const wording = COLAB_LINE_WORDING[language];
	const s: Partial<Record<string, unknown>> = status && typeof status === "object" ? { ...status } : {};
	const cu: ColabCuInfo = {
		...(typeof s.cuBalance === "number" ? { cuBalance: s.cuBalance } : {}),
		...(typeof s.cuRatePerHour === "number" ? { cuRatePerHour: s.cuRatePerHour } : {}),
		...(typeof s.cuCheckedAt === "string" ? { cuCheckedAt: s.cuCheckedAt } : {}),
	};
	if (s.state === "on-browser") {
		const nowMs = typeof s.nowMs === "number" ? s.nowMs : Date.now();
		const min = s.remainingMin;
		const idle = typeof min === "number" && Number.isFinite(min) ? wording.idle(Math.max(0, Math.floor(min))) : wording.noAutoRelease;
		return `${colabOnPrefix({ gpu: s.gpu }, language)} · ${wording.browser} · ${idle}${colabCuSuffix(cu, nowMs, language)}`;
	}
	if (s.state === "on") {
		const min = s.remainingMin;
		const extra = { gpu: s.gpu as string | undefined, others: s.others as ColabOtherSession[] | undefined };
		if (typeof min !== "number" || !Number.isFinite(min)) return colabOnPrefix(extra, language);
		return COLAB_ONLINE_TEXT(Math.max(0, Math.floor(min)), cu, typeof s.nowMs === "number" ? s.nowMs : Date.now(), extra, language);
	}
	if (s.state === "blocked") return wording.blocked;
	if (s.state === "starting" || s.state === "stopping") {
		const pid = s.pid;
		const pidPart = typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0 ? ` (PID ${pid})` : "";
		return wording[s.state] + pidPart;
	}
	if (s.state === "released") {
		const idle = s.idleStopMin;
		if (typeof idle === "number" && Number.isFinite(idle) && idle > 0) {
			return wording.released(idle) + (platform === "pi" ? wording.piHint : wording.agyHint);
		}
	}
	return wording.off + (platform === "pi" ? "" : wording.agyHint);
}

/**
 * The failure state, in priority order (design R8): blocked (csearch recorded Colab's stale-ssh
 * 429) > off for an unaccepted non-loopback session or a browser without a matching watchdog >
 * released (the last successful health puts us past the idle-return point, with a 60s margin) >
 * plain offline. No remembered success keeps the plain state.
 */
export function colabFailureStatus(csearchHome?: string, lastOk?: ColabLastOk, nowMs: number = Date.now()): ColabFailureStatus {
	const read = readColabSessionRecord(colabSessionPath(csearchHome));
	const loaded = read.ok ? colabStatusSessionFromRecord(read.rec) : read;
	if (loaded.ok && !("browser" in loaded) && loaded.session.tunnelError === COLAB_TUNNEL_ERROR_ALREADY_ACTIVE) return { state: "blocked" };
	if (!loaded.ok && loaded.reason === "non-loopback-host") return { state: "off" };
	if (read.ok && read.rec.kind === "browser" && (!loaded.ok || !lastOk?.browser || loaded.session.idleStopMin !== lastOk.idleStopMin)) return { state: "off" };
	if (loaded.ok && read.ok && read.rec.kind !== "browser" && lastOk?.browser) return { state: "off" };
	if (
		lastOk &&
		Number.isFinite(lastOk.atMs) &&
		Number.isFinite(nowMs) &&
		Number.isFinite(lastOk.idleSeconds) &&
		lastOk.idleSeconds >= 0 &&
		Number.isFinite(lastOk.idleStopMin) &&
		lastOk.idleStopMin > 0 &&
		(nowMs - lastOk.atMs) / 1000 + lastOk.idleSeconds >= lastOk.idleStopMin * 60 - 60
	) {
		return { state: "released", idleStopMin: lastOk.idleStopMin };
	}
	return { state: "off" };
}

/** The failure badge in pi's wording (`colabFailureStatus` + `colabStatusLine`), kept for existing callers. */
export function colabFailureText(csearchHome?: string, lastOk?: ColabLastOk, nowMs: number = Date.now()): string {
	return colabStatusLine(colabFailureStatus(csearchHome, lastOk, nowMs), { platform: "pi" });
}

/** Remaining idle-return minutes: `max(0, floor(idle_stop_min - idle_seconds / 60))` (design R2.3). */
export function remainingIdleMin(idleStopMin: number, idleSeconds: number): number {
	return Math.max(0, Math.floor(idleStopMin - idleSeconds / 60));
}

async function requestJson(
	url: string,
	apiKey: string,
	fetchImpl: typeof fetch,
	timeoutMs: number,
	init: { method: string; body?: unknown } = { method: "GET" },
): Promise<ColabJsonResult> {
	const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
	if (init.body !== undefined) headers["Content-Type"] = "application/json";
	let res: Response;
	try {
		res = await fetchImpl(url, {
			method: init.method,
			// No request (GET /health or a POST body) may follow a 307/308 to an external Location.
			redirect: "error",
			headers,
			...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (e) {
		const name = e instanceof Error ? e.name : "";
		const reason: ColabFailureReason = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network";
		return { ok: false, reason, error: scrubColabText(e instanceof Error ? e.message : String(e), apiKey) };
	}
	if (!res || !res.ok) {
		let detail = "";
		try {
			detail = await res.text();
		} catch {
			/* a body we cannot read only means a shorter error line */
		}
		return { ok: false, reason: "http-error", error: scrubColabText(`HTTP ${res?.status ?? "?"} ${detail}`, apiKey) };
	}
	let body: unknown;
	try {
		body = await res.json();
	} catch {
		return { ok: false, reason: "bad-json-response", error: "response is not JSON" };
	}
	if (!body || typeof body !== "object" || Array.isArray(body)) {
		return { ok: false, reason: "bad-json-response", error: "response is not an object" };
	}
	return { ok: true, body: body as Record<string, unknown> };
}

function resolveSession(opts: ColabClientOptions): ColabLoadResult {
	// An injected session gets the same validation as a file-read one: callers must not be able to
	// hand in a public `base_url` and turn this client into a remote proxy.
	if (opts.session) {
		if (!isLoopbackBaseUrl(opts.session.baseUrl)) return { ok: false, reason: "non-loopback-host" };
		if (!validApiKey(opts.session.apiKey)) return { ok: false, reason: "bad-api-key" };
		return { ok: true, session: opts.session };
	}
	return loadColabSession({ csearchHome: opts.csearchHome });
}

/**
 * `GET /health` (design §4.2): 1500ms, no retry. A non-`ok` status or a negative/non-finite
 * `idle_seconds` counts as off, exactly like a timeout or a refused connection.
 */
export async function checkHealth(
	opts: ColabClientOptions & { allowBrowserTunnel?: boolean; browserTimeoutMs?: number } = {},
): Promise<ColabHealthResult> {
	if (opts.allowBrowserTunnel && !opts.session) {
		const status = loadColabStatusSession(colabSessionPath(opts.csearchHome));
		if (status.ok && "browser" in status) return checkBrowserHealth(status.session, opts);
	}
	const loaded = resolveSession(opts);
	if (!loaded.ok) return loaded;
	const { session } = loaded;
	if (opts.allowBrowserTunnel && session.browser) {
		return checkBrowserHealth(session, { ...opts, browserTimeoutMs: opts.timeoutMs ?? COLAB_HEALTH_TIMEOUT_MS });
	}
	const fetchImpl = opts.fetch ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") return { ok: false, reason: "network", error: "fetch unavailable" };
	const res = await requestJson(`${session.baseUrl}/health`, session.apiKey, fetchImpl, opts.timeoutMs ?? COLAB_HEALTH_TIMEOUT_MS);
	if (!res.ok) return res;
	if (res.body.status !== "ok") return { ok: false, reason: "bad-json-response", error: "status is not ok" };
	const idleSeconds = res.body.idle_seconds;
	if (typeof idleSeconds !== "number" || !Number.isFinite(idleSeconds)) {
		return { ok: false, reason: "bad-json-response", error: "idle_seconds is not finite" };
	}
	// A negative idle time cannot happen on a live server and would make the remaining minutes grow
	// past `idle_stop_min`, so it is an invalid response (실측: the server's monotonic counter is >= 0).
	if (idleSeconds < 0) {
		return { ok: false, reason: "bad-json-response", error: "idle_seconds is negative" };
	}
	return {
		ok: true,
		idleSeconds,
		idleStopMin: session.idleStopMin,
		remainingMin: remainingIdleMin(session.idleStopMin, idleSeconds),
		atMs: (opts.now ?? Date.now)(),
		...(session.gpu ? { gpu: session.gpu } : {}),
		...(session.cuBalance !== undefined ? { cuBalance: session.cuBalance } : {}),
		...(session.cuRatePerHour !== undefined ? { cuRatePerHour: session.cuRatePerHour } : {}),
		...(session.cuCheckedAt ? { cuCheckedAt: session.cuCheckedAt } : {}),
	};
}

/** The status line's only request to a browser runtime (#229): one Bearer `GET /health`, no redirect. */
async function checkBrowserHealth(
	session: ColabBrowserSession,
	opts: ColabClientOptions & { browserTimeoutMs?: number },
): Promise<ColabHealthResult> {
	const fetchImpl = opts.fetch ?? globalThis.fetch;
	// Browser failures carry only the reason: server or error text could echo the key in another case or in a form
	// that JSON escaping turns back into it, and the status line never shows that text (#229).
	const { idleStopMin } = session;
	const failure = { ok: false, browser: true, ...(idleStopMin > 0 ? { idleStopMin } : {}) } as const;
	if (typeof fetchImpl !== "function") return { ...failure, reason: "network" };
	const res = await requestJson(`${session.baseUrl}/health`, session.apiKey, fetchImpl, opts.browserTimeoutMs ?? 5000);
	if (!res.ok) return { ...failure, reason: res.reason };
	if (res.body.status !== "ok") return { ...failure, reason: "bad-json-response" };
	const idleSeconds = res.body.idle_seconds;
	let idle: ColabBrowserHealthOk["idle"];
	if (idleStopMin > 0) {
		if (typeof idleSeconds !== "number" || !Number.isFinite(idleSeconds) || idleSeconds < 0) return { ...failure, reason: "bad-json-response" };
		idle = { idleSeconds, idleStopMin, remainingMin: remainingIdleMin(idleStopMin, idleSeconds) };
	}
	return browserHealthWithoutKey(
		{
			ok: true,
			browser: true,
			atMs: (opts.now ?? Date.now)(),
			...(idle ? { idle } : {}),
			...(session.gpu ? { gpu: session.gpu } : {}),
			...(session.cuBalance !== undefined ? { cuBalance: session.cuBalance } : {}),
			...(session.cuRatePerHour !== undefined ? { cuRatePerHour: session.cuRatePerHour } : {}),
			...(session.cuCheckedAt ? { cuCheckedAt: session.cuCheckedAt } : {}),
		},
		session.apiKey,
	);
}

/**
 * The browser result exactly as the status line renders it (`on-browser`, `nowMs = atMs`, every platform and language):
 * when the key would show in that text or in the result, the gpu/CU extras are dropped; a key inside the fixed wording
 * itself can never be shown safely, so the check fails as `bad-api-key` (#229).
 */
function browserHealthWithoutKey(full: ColabBrowserHealthOk, apiKey: string): ColabHealthResult {
	const key = apiKey.toLowerCase();
	const shows = (h: ColabBrowserHealthOk): boolean =>
		JSON.stringify(h).toLowerCase().includes(key) ||
		(["ko", "en"] as const).some((language) =>
			(["pi", "agy"] as const).some((platform) =>
				colabStatusLine({ ...h, state: "on-browser", nowMs: h.atMs, remainingMin: h.idle?.remainingMin }, { platform, language }).toLowerCase().includes(key),
			),
		);
	if (!shows(full)) return full;
	const bare: ColabBrowserHealthOk = { ok: true, browser: true, atMs: full.atMs, ...(full.idle ? { idle: full.idle } : {}) };
	if (!shows(bare)) return bare;
	return { ok: false, reason: "bad-api-key", browser: true };
}

/**
 * The other live csearch sessions: sort a bounded directory sample by name and probe up to `COLAB_MAX_OTHER_SESSIONS`
 * whose `session_name` is valid and differs from the default session's, each given the same validation (loopback only,
 * size limit) and the same `/health` check. Never throws and never returns a key: a missing folder, a broken file, a
 * dead or slow session just leaves that session out, and without a loadable default session nothing is requested.
 */
export async function checkOtherColabSessions(opts: ColabClientOptions = {}): Promise<ColabOtherSession[]> {
	try {
		const main = loadColabSession({ csearchHome: opts.csearchHome });
		if (!main.ok) return [];
		const dir = path.join(resolveCsearchHome(opts.csearchHome), COLAB_SESSIONS_DIR);
		const files: string[] = [];
		const entries = fs.opendirSync(dir);
		try {
			for (let i = 0; i < COLAB_MAX_SESSION_ENTRIES; i++) {
				const entry = entries.readSync();
				if (!entry) break;
				if (entry.isFile() && entry.name.endsWith(".json")) files.push(entry.name);
			}
		} finally {
			entries.closeSync();
		}
		files.sort();
		const seen = new Set<string | undefined>([main.session.sessionName]);
		const candidates: ColabSession[] = [];
		for (const [index, f] of files.entries()) {
			if (candidates.length >= COLAB_MAX_OTHER_SESSIONS) break;
			// Yield between batches even if every file is broken.
			if (index > 0 && index % 8 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
			const loaded = loadColabSessionFile(path.join(dir, f));
			if (!loaded.ok || seen.has(loaded.session.sessionName) || !loaded.session.sessionName) continue;
			seen.add(loaded.session.sessionName);
			candidates.push(loaded.session);
		}
		const results = await Promise.all(
			candidates.map((session) => checkHealth({ session, fetch: opts.fetch, now: opts.now, timeoutMs: opts.timeoutMs })),
		);
		const keys = [main.session.apiKey, ...candidates.map((s) => s.apiKey)];
		return candidates.flatMap((s, i) => {
			const name = s.sessionName;
			if (!results[i].ok || !name || keys.some((key) => name.includes(key))) return [];
			const gpu = s.gpu;
			return [{ name, ...(gpu && !keys.some((key) => gpu.includes(key)) ? { gpu } : {}) }];
		});
	} catch {
		return [];
	}
}

/** `POST /v1/judge` (design §4.3): 3000ms by default, no retry, body passed through as given. */
export async function postJudge(req: unknown, opts: ColabClientOptions = {}): Promise<ColabJsonResult> {
	return postJson("/v1/judge", req, COLAB_JUDGE_TIMEOUT_MS, opts);
}

/** `POST /v1/embeddings` (design §4.4): 15000ms by default, no retry. */
export async function postEmbeddings(req: unknown, opts: ColabClientOptions = {}): Promise<ColabJsonResult> {
	return postJson("/v1/embeddings", req, COLAB_EMBEDDINGS_TIMEOUT_MS, opts);
}

async function postJson(route: string, req: unknown, defaultTimeoutMs: number, opts: ColabClientOptions): Promise<ColabJsonResult> {
	const loaded = resolveSession(opts);
	if (!loaded.ok) return loaded;
	const fetchImpl = opts.fetch ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") return { ok: false, reason: "network", error: "fetch unavailable" };
	return requestJson(
		`${loaded.session.baseUrl}${route}`,
		loaded.session.apiKey,
		fetchImpl,
		opts.timeoutMs ?? defaultTimeoutMs,
		{ method: "POST", body: req ?? {} },
	);
}

/**
 * The default csearch home's `kind: "browser"` session, file only. `csearchHome` must be unset or the exact string
 * `resolveCsearchHome()` returns: no resolving or case folding, so `C:`, a trailing separator or a relative alias fails.
 */
function loadBrowserJudgeSession(csearchHome: string | undefined): { ok: true; session: ColabBrowserSession } | { ok: false; reason: ColabFailureReason } {
	if (csearchHome !== undefined && csearchHome !== resolveCsearchHome()) return { ok: false, reason: "not-default-home" };
	const status = loadColabStatusSession(colabSessionPath());
	if (!status.ok) return status;
	return "browser" in status ? { ok: true, session: status.session } : { ok: false, reason: "bad-base-url" };
}

/** Whether shadow-mode Jev may use `postBrowserJudge`: no network request. */
export function hasBrowserJudgeSession(opts: { csearchHome?: string } = {}): boolean {
	return loadBrowserJudgeSession(opts.csearchHome).ok;
}

/** At most 64 KiB of JSON: a larger Content-Length is not read, a longer stream is cancelled. Undefined when over or not JSON. */
async function readBrowserJson(res: Response): Promise<unknown> {
	if (Number(res.headers.get("content-length")) > COLAB_BROWSER_JUDGE_MAX_BYTES || !res.body) {
		await res.body?.cancel().catch(() => {});
		return undefined;
	}
	const reader = res.body.getReader();
	const chunks: Uint8Array[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > COLAB_BROWSER_JUDGE_MAX_BYTES) {
			await reader.cancel().catch(() => {});
			return undefined;
		}
		chunks.push(value);
	}
	try {
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		return undefined;
	}
}

/**
 * Shadow-mode `POST /v1/judge` to the default home's browser session: one Bearer request, no redirect, no retry,
 * 5000ms by default. Failures carry the reason only (server text could echo the key in another case or escaped), and
 * success returns just `answers` (rejected when it holds the key in any case) plus an allow-listed `model`.
 */
export async function postBrowserJudge(
	req: unknown,
	opts: { csearchHome?: string; timeoutMs?: number; fetch?: typeof fetch; signal?: AbortSignal } = {},
): Promise<ColabJsonResult & { browser?: true }> {
	const fail = (reason: ColabFailureReason) => ({ ok: false as const, reason, browser: true as const });
	const loaded = loadBrowserJudgeSession(opts.csearchHome);
	if (!loaded.ok) return fail(loaded.reason);
	const { baseUrl, apiKey } = loaded.session;
	const fetchImpl = opts.fetch ?? globalThis.fetch;
	if (typeof fetchImpl !== "function") return fail("network");
	let body: unknown;
	try {
		const timeout = AbortSignal.timeout(opts.timeoutMs ?? COLAB_BROWSER_JUDGE_TIMEOUT_MS);
		const res = await fetchImpl(`${baseUrl}/v1/judge`, {
			method: "POST",
			redirect: "error",
			headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
			body: JSON.stringify(req ?? {}),
			signal: opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout,
		});
		if (!res || !res.ok) {
			await res?.body?.cancel().catch(() => {});
			return fail("http-error");
		}
		body = await readBrowserJson(res);
	} catch (e) {
		const name = e instanceof Error ? e.name : "";
		return fail(name === "TimeoutError" || name === "AbortError" ? "timeout" : "network");
	}
	const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
	if (!isObject(body) || !isObject(body.answers)) return fail("bad-json-response");
	const key = apiKey.toLowerCase();
	// parseAnswers passes choice values and probability names on to results, logs and error text.
	try {
		if (JSON.stringify(body.answers).toLowerCase().includes(key)) return fail("bad-json-response");
	} catch {
		// A deeply nested reply can fit within 64 KiB but exceed the serializer's stack.
		return fail("bad-json-response");
	}
	const model = body.model;
	const keepModel = typeof model === "string" && COLAB_BROWSER_MODEL_RE.test(model) && !model.toLowerCase().includes(key);
	return { ok: true, body: { answers: body.answers, ...(keepModel ? { model } : {}) } };
}

// ---- colab-status shared store (survives /reload, one jiti copy per extension) ----

export const COLAB_STATUS_STORE_KEY = Symbol.for("xiegent.colab-status.v1");

export interface ColabStatusStore {
	lastOk?: ColabLastOk;
	upState: "idle" | "running" | "failed";
	upLogPath?: string;
	confirming?: boolean;
	upChild?: unknown;
	upTimer?: unknown;
}

/** Mutates a plain-object store back to a valid shape, dropping broken fields; anything else yields a fresh store. */
export function normalizeColabStatusStore(raw: unknown): ColabStatusStore {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { upState: "idle" };
	const store = raw as ColabStatusStore & Record<string, unknown>;
	const lo = store.lastOk as ColabLastOk | undefined;
	if (
		lo !== undefined &&
		(!lo ||
			typeof lo !== "object" ||
			!Number.isFinite(lo.atMs) ||
			!Number.isFinite(lo.idleSeconds) ||
			lo.idleSeconds < 0 ||
			!Number.isFinite(lo.idleStopMin) ||
			lo.idleStopMin <= 0)
	) {
		store.lastOk = undefined;
	}
	if (store.upState !== "running" && store.upState !== "failed") store.upState = "idle";
	if (store.upState !== "idle" && typeof store.upLogPath !== "string") store.upState = "idle";
	if (typeof store.confirming !== "boolean") store.confirming = false;
	return store;
}

/** The one shared store slot; a broken slot value is repaired in place (same symbol, replaced value if unusable). */
export function getColabStatusStore(globalObj: typeof globalThis = globalThis): ColabStatusStore {
	const slot = globalObj as unknown as Record<symbol, unknown>;
	const store = normalizeColabStatusStore(slot[COLAB_STATUS_STORE_KEY]);
	slot[COLAB_STATUS_STORE_KEY] = store;
	return store;
}

// ---- onColabOnline bus (design §4.6) ----

export const COLAB_BUS_KEY = Symbol.for("xiegent.colab-online.v1");

export interface ColabOnlineEvent {
	atMs: number;
	idleSeconds: number;
	idleStopMin: number;
	remainingMin: number;
}

export type ColabOnlineListener = (event: ColabOnlineEvent) => void | Promise<void>;

export interface ColabOnlineBus {
	isOnline: boolean;
	lastOnlineEvent?: ColabOnlineEvent;
	listeners: Set<ColabOnlineListener>;
}

/** The one shared slot (pi loads each extension in its own jiti loader, so module state is not shared). */
export function getColabOnlineBus(globalObj: typeof globalThis = globalThis): ColabOnlineBus {
	const slot = globalObj as unknown as Record<symbol, ColabOnlineBus | undefined>;
	const existing = slot[COLAB_BUS_KEY];
	if (existing) return existing;
	const created: ColabOnlineBus = { isOnline: false, listeners: new Set() };
	slot[COLAB_BUS_KEY] = created;
	return created;
}

function callListener(listener: ColabOnlineListener, event: ColabOnlineEvent): void {
	try {
		void Promise.resolve(listener(event)).catch(() => {});
	} catch {
		/* a throwing listener never breaks the publisher or the other listeners */
	}
}

/**
 * Subscribes to `off -> on` transitions. With `replayIfOnline` (default) a subscriber that
 * arrives after the transition already happened still gets that event once, via microtask.
 */
export function subscribeColabOnline(
	listener: ColabOnlineListener,
	opts: { replayIfOnline?: boolean; bus?: ColabOnlineBus } = {},
): () => void {
	const bus = opts.bus ?? getColabOnlineBus();
	bus.listeners.add(listener);
	if ((opts.replayIfOnline ?? true) && bus.isOnline && bus.lastOnlineEvent) {
		const replay = bus.lastOnlineEvent;
		queueMicrotask(() => {
			if (bus.listeners.has(listener)) callListener(listener, replay);
		});
	}
	return () => {
		bus.listeners.delete(listener);
	};
}

/**
 * Publishes the current status. `true` fires listeners only on `off -> on` (returns `true`
 * then, `false` on an `on -> on` no-op); `false` clears the stored event.
 */
export function publishColabStatus(online: boolean, event?: ColabOnlineEvent, bus?: ColabOnlineBus): boolean {
	const target = bus ?? getColabOnlineBus();
	if (!online) {
		target.isOnline = false;
		target.lastOnlineEvent = undefined;
		return false;
	}
	if (target.isOnline) {
		if (event) target.lastOnlineEvent = event;
		return false;
	}
	target.isOnline = true;
	if (!event) return true;
	target.lastOnlineEvent = event;
	const listeners = Array.from(target.listeners);
	for (const listener of listeners) callListener(listener, event);
	return true;
}

/** Test helper: empties a bus (the passed one, or the shared slot) without touching other tests' listeners. */
export function resetColabOnlineBusForTest(bus?: ColabOnlineBus): void {
	const target = bus ?? getColabOnlineBus();
	target.isOnline = false;
	target.lastOnlineEvent = undefined;
	target.listeners.clear();
}
