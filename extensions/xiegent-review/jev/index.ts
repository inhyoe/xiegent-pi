/**
 * Xiegent Jev: Jev classification with a fallback provider, plus Command Code's DeepSeek chat model.
 *
 * - pi 1.1.0 ships `vercel-ai-gateway/typesafe-ai/jev` and `opencode/jev-1.13-free`; ../shared/jev-fallback.ts uses them after Command Code.
 *   This file must not register `vercel-ai-gateway`: registerProvider replaces the built-in provider and its
 *   ~250 chat models.
 * - This file registers provider `commandcode` with the fallback classifier `typesafe/jev`
 *   (POST https://api.commandcode.ai/provider/v1/systemone) and the chat model `deepseek/deepseek-v4.1-flash-fast`.
 *   The chat model sets `compat.sendSessionAffinityHeaders`. From 2026-12-23 00:00 UTC, Command Code
 *   rejects GOAT, Pro, and Max calls to `/v1/chat/completions`, `/v1/responses`, and `/v1/messages`
 *   that have no session id (`400 session_id_required`). Pi sends the pi session id as
 *   `x-session-affinity` (and `session_id`) on Chat Completions only when that flag is set.
 *   Compaction and summaries set cache retention to none, and Pi then omits those headers, so
 *   `before_provider_headers` also sets `CommandCode-Session-Id` from the same pi session id.
 *   An in-memory `--no-session` child still has a session id. System One is a decision model and
 *   does not get one. The flag stays on the chat model: `registerProvider` keeps each model's
 *   compat and does not copy a provider-level compat field.
 *
 * Pi's built-in System One client is not exported to extensions, so the client below mirrors it, the way
 * senpi (oh-my-openagent's pi fork, MIT) keeps one shared System One client with thin per-provider transports:
 * same wire format (bool questions travel as "noul"), same result shape, Bearer auth.
 *
 * Key: `commandcode` entry in ~/.pi/agent/auth.json ({"type":"api_key","key":...}), else $COMMANDCODE_API_KEY.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { defaultShadowLogFile } from "../../shared/jev-fallback.ts";
import { parseAnswers, wireRequest } from "../../shared/jev-wire.ts";

export { classifyDifficulty } from "./difficulty.ts";
export type { RouteDecision } from "./difficulty.ts";

const PROVIDER = "commandcode";
const BASE_URL = "https://api.commandcode.ai/provider/v1";
const API = "commandcode-system-one";
const LABEL = "Command Code System One";
/** Cloudflare in front of Command Code rejects some default user agents. */
const USER_AGENT = "xiegent/0.1";
/** $ per million input tokens for Jev (output tokens are free). */
const COST_PER_MTOK = 0.042;

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export function parseUsage(u: unknown) {
	if (!isRecord(u) || (u.input_tokens === undefined && u.output_tokens === undefined)) return undefined;
	const n = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
	const input = n(u.input_tokens);
	const output = n(u.output_tokens);
	const total = (input * COST_PER_MTOK) / 1_000_000;
	return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: total, output: 0, cacheRead: 0, cacheWrite: 0, total } };
}

const SESSION_HEADER = "commandcode-session-id";

const CHAT_MARKER = "x-xiegent-commandcode-chat";
const SESSION_HEADERS = new Set([SESSION_HEADER, "session_id", "x-session-affinity"]);

/**
 * Puts the pi session id on Command Code chat requests. Pi's affinity headers are omitted when
 * cache retention is none (compaction and summaries), and Command Code still requires an id there.
 * Leaves a header the caller already set.
 */
function attachCommandCodeSessionId(headers: Record<string, string | null>, sessionId: string): void {
	if (sessionId.trim() === "") return;
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === SESSION_HEADER && typeof value === "string" && value.trim() !== "") return;
	}
	headers["CommandCode-Session-Id"] = sessionId;
}

/** Provider-wide and caller-supplied session headers must not reach System One. */
function systemOneHeaders(apiKey: string, extra: unknown): Record<string, string> {
	const headers: Record<string, string> = {
		authorization: `Bearer ${apiKey}`,
		"content-type": "application/json",
		"user-agent": USER_AGENT,
	};
	if (!isRecord(extra)) return headers;
	for (const [key, value] of Object.entries(extra)) {
		if (SESSION_HEADERS.has(key.toLowerCase()) || typeof value !== "string") continue;
		headers[key] = value;
	}
	return headers;
}

async function post(url: string, apiKey: string, body: unknown, options: any): Promise<unknown> {
	const doFetch = options?.fetch ?? globalThis.fetch;
	const maxRetries = options?.maxRetries ?? 2;
	for (let attempt = 0; ; attempt++) {
		const timeout = options?.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
		const signal = options?.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options?.signal ?? timeout);
		try {
			const res = await doFetch(url, {
				method: "POST",
				headers: systemOneHeaders(apiKey, options?.headers),
				body: JSON.stringify(body),
				signal,
			});
			if (res.ok) return await res.json();
			const text = (await res.text()).slice(0, 500);
			const retryable = res.status === 429 || res.status >= 500;
			if (!retryable || attempt >= maxRetries) throw new Error(`${LABEL} returned ${res.status}: ${text}`);
		} catch (e: any) {
			if (options?.signal?.aborted || attempt >= maxRetries || String(e?.message ?? "").startsWith(LABEL)) throw e;
		}
		await new Promise((r) => setTimeout(r, 500 * 2 ** attempt));
	}
}

async function classify(model: any, context: any, options: any) {
	const output: any = { api: model.api, provider: model.provider, model: model.id, answers: {}, stopReason: "stop", timestamp: Date.now() };
	try {
		if (context.images?.length) throw new Error(`${LABEL} does not support image input`);
		if (!options?.apiKey) throw new Error(`No API key for provider: ${model.provider}`);
		const url = new URL("systemone", `${String(model.baseUrl ?? BASE_URL).replace(/\/+$/u, "")}/`).toString();
		const body = await post(url, options.apiKey, { model: model.id, ...wireRequest(context) }, options);
		if (!isRecord(body)) throw new Error(`${LABEL} returned an unexpected response`);
		const usage = parseUsage(body.usage);
		if (usage) output.usage = usage;
		output.answers = parseAnswers(body.answers, context);
	} catch (e: any) {
		output.stopReason = options?.signal?.aborted ? "aborted" : "error";
		output.errorMessage = e?.message ?? String(e);
	}
	return output;
}

export function summarizeColabJudgeLog(logFile = defaultShadowLogFile()): { text: string; level: "info" | "warning" } {
	let raw: string;
	try {
		if (!fs.existsSync(logFile)) {
			return { text: "colab-judge: 기록된 그림자 판정 로그가 없습니다.", level: "info" };
		}
		raw = fs.readFileSync(logFile, "utf8");
	} catch (err) {
		return { text: `colab-judge: 로그를 읽지 못했습니다 (${String((err as Error)?.message ?? err)})`, level: "warning" };
	}

	const lines = raw.split(/\r?\n/u).filter((l) => l.trim() !== "");
	if (lines.length === 0) {
		return { text: "colab-judge: 기록된 그림자 판정 로그가 없습니다.", level: "info" };
	}

	let total = 0;
	let badLines = 0;
	let colabSuccess = 0;
	let compared = 0;
	let agreed = 0;
	let jevMsSum = 0;
	let jevMsCount = 0;
	let colabMsSum = 0;
	let colabMsCount = 0;
	const byCaller = new Map<string, { total: number; compared: number; agreed: number }>();

	for (const line of lines) {
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			badLines += 1;
			continue;
		}
		if (!isRecord(entry)) {
			badLines += 1;
			continue;
		}
		total += 1;
		const callerRaw = typeof entry.caller === "string" && entry.caller.trim() !== "" ? entry.caller.trim() : "unknown";
		const caller = callerRaw.replace(/[\x00-\x1f\x7f]/g, "");
		const hasAgree = typeof entry.agree === "boolean";
		const colabOk = (entry.colab !== null && entry.colab !== undefined && !entry.colabError) || (hasAgree && !entry.colabError);
		if (colabOk) colabSuccess += 1;
		if (hasAgree) {
			compared += 1;
			if (entry.agree === true) agreed += 1;
		}
		if (typeof entry.jevMs === "number" && Number.isFinite(entry.jevMs) && entry.jevMs >= 0) {
			jevMsSum += entry.jevMs;
			jevMsCount += 1;
		}
		if (colabOk && typeof entry.colabMs === "number" && Number.isFinite(entry.colabMs) && entry.colabMs >= 0) {
			colabMsSum += entry.colabMs;
			colabMsCount += 1;
		}
		const prev = byCaller.get(caller) ?? { total: 0, compared: 0, agreed: 0 };
		prev.total += 1;
		if (hasAgree) {
			prev.compared += 1;
			if (entry.agree === true) prev.agreed += 1;
		}
		byCaller.set(caller, prev);
	}

	if (total === 0) {
		return { text: `colab-judge: 유효한 기록 없음 (깨진 줄 ${badLines}건 건너뜀)`, level: "warning" };
	}

	const pct = (a: number, b: number) => (b > 0 ? `${((a / b) * 100).toFixed(1)}%` : "n/a");
	const agreeText = compared > 0 ? `${compared}건 중 ${agreed}건 일치 (${pct(agreed, compared)})` : "비교 가능 건 없음";
	const jevAvg = jevMsCount > 0 ? `${Math.round(jevMsSum / jevMsCount)}ms` : "n/a";
	const colabAvg = colabMsCount > 0 ? `${Math.round(colabMsSum / colabMsCount)}ms` : "n/a";
	const badSuffix = badLines > 0 ? ` · 깨진 줄 ${badLines}건 건너뜀` : "";
	const header = `colab-judge: 전체 ${total}건 · Colab 성공 ${colabSuccess}건 · ${agreeText} · 평균 지연 Jev ${jevAvg} vs Colab ${colabAvg}${badSuffix}`;

	const callerLines = [...byCaller.entries()]
		.sort(([a], [b]) => a.localeCompare(b))
		.map(([caller, st]) =>
			st.compared > 0
				? `- ${caller}: ${st.agreed}/${st.compared} (${pct(st.agreed, st.compared)}, 전체 ${st.total}건)`
				: `- ${caller}: 비교 없음 (전체 ${st.total}건)`,
		);

	return { text: [header, ...callerLines].join("\n"), level: "info" };
}

export default function xiegentJev(pi: ExtensionAPI, opts?: { shadowLogFile?: string }) {
	// The header event has no request model. ctx.model is the selection, which can differ after
	// routing. Pi resolves model headers for the actual request; consume this marker in the hook.
	const chatMarker = randomUUID();
	// One registration holds both models: a second registerProvider("commandcode") call would replace the first.
	// DeepSeek settings mirror pi's built-in opencode-go "deepseek-v4.1-flash"; Command Code lists no prices, so cost is 0.
	pi.registerProvider(PROVIDER, {
		baseUrl: BASE_URL,
		apiKey: "$COMMANDCODE_API_KEY", // auth.json "commandcode" credential takes precedence
		headers: { "User-Agent": USER_AGENT },
		models: [
			{
				type: "classifier",
				id: "typesafe/jev",
				name: "Jev (Command Code)",
				api: API,
				baseUrl: BASE_URL,
				input: ["text"],
				cost: { input: COST_PER_MTOK, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 64000,
			},
			{
				id: "deepseek/deepseek-v4.1-flash-fast",
				name: "DeepSeek V4.1 Flash Fast",
				api: "openai-completions",
				headers: { [CHAT_MARKER]: chatMarker },
				reasoning: true,
				thinkingLevelMap: { off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" },
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				compat: {
					supportsStore: false,
					supportsDeveloperRole: false,
					maxTokensField: "max_tokens",
					requiresReasoningContentOnAssistantMessages: true,
					thinkingFormat: "deepseek",
					// Pi's documented Command Code setting. Same id for every request of one pi session,
					// including an in-memory `--no-session` child (pi still assigns that session an id).
					sendSessionAffinityHeaders: true,
				},
				contextWindow: 1_000_000,
				maxTokens: 384_000,
			},
		],
		classifiers: { [API]: { classify } },
	} as any);

	// Compaction and summaries keep the pi session id but set cache retention to none, which drops
	// the affinity headers. Command Code reads this header first.
	pi.on("before_provider_headers", (event, ctx) => {
		if (event.headers[CHAT_MARKER] !== chatMarker) return;
		delete event.headers[CHAT_MARKER];
		attachCommandCodeSessionId(event.headers, ctx.sessionManager.getSessionId());
	});

	pi.registerCommand("colab-judge", {
		description: "Show Colab vs Jev shadow judge agreement statistics",
		handler: async (_args: string, ctx: any) => {
			try {
				const summary = summarizeColabJudgeLog(opts?.shadowLogFile ?? defaultShadowLogFile());
				ctx?.ui?.notify?.(summary.text, summary.level);
			} catch (err) {
				ctx?.ui?.notify?.(`colab-judge: ${String((err as Error)?.message ?? err)}`, "warning");
			}
		},
	});
}
