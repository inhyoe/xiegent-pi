/**
 * Jev with provider fallback and optional Colab `/v1/judge` shadow/primary integration.
 * Pure: no module state and no pi imports, so any extension can import it.
 *
 * Order: Command Code's Jev (registered by ./index.ts), then pi's built-in OpenCode Zen `jev-1.13-free` (no charge),
 * then pi's built-in Vercel AI Gateway Jev last: its free tier refuses Jev (403 RestrictedModelsError, about 0.9 s per call)
 * until credits are bought.
 * A provider whose model is not registered is skipped. An "error" result (including a missing API key)
 * moves on to the next provider; an "aborted" result stops, because the caller cancelled.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	COLAB_BROWSER_JUDGE_TIMEOUT_MS,
	COLAB_JUDGE_TIMEOUT_MS,
	getColabOnlineBus,
	hasBrowserJudgeSession,
	loadColabSession,
	postBrowserJudge,
	postJudge,
	scrubColabText,
	type ColabJsonResult,
} from "./colab-client.ts";
import { parseAnswers, prepareColabJudgeRequest } from "./jev-wire.ts";

export const JEV_CHAIN: ReadonlyArray<readonly [provider: string, id: string]> = [
	["commandcode", "typesafe/jev"],
	["opencode", "jev-1.13-free"],
	["vercel-ai-gateway", "typesafe-ai/jev"],
];

export type ColabJudgeMode = "off" | "shadow" | "primary";

const SHADOW_LOG_MAX_BYTES = 10 * 1024 * 1024;
const COLAB_PRIMARY_PROVIDER = "colab/qwen3-reranker";

export type ColabJudgeRoute = "loopback" | "browser";

export interface ColabJudgeClient {
	isAvailable?: () => boolean;
	/** The route `isAvailable` chose; a client without it is loopback. */
	route?: () => ColabJudgeRoute;
	postJudge: (
		req: unknown,
		opts?: { timeoutMs?: number; csearchHome?: string; signal?: AbortSignal },
	) => Promise<ColabJsonResult>;
}

export interface ClassifyJevOptions {
	maxRetries?: number;
	timeoutMs?: number;
	signal?: AbortSignal;
	apiKey?: string;
	colabMode?: unknown;
	colabClient?: ColabJudgeClient;
	shadowLogFile?: string;
	csearchHome?: string;
	caller?: string;
	now?: () => number;
	[key: string]: unknown;
}

export interface ClassifierRegistry {
	findOfType(type: "classifier", provider: string, id: string): unknown;
	classify(model: unknown, context: unknown, options?: unknown): Promise<any>;
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

export function resolveColabJudgeMode(colabMode?: unknown): ColabJudgeMode {
	const raw = colabMode !== undefined ? colabMode : process.env.XIEGENT_COLAB_JUDGE_MODE;
	// Shadow mode adds one Colab call to every Jev judgment, and only /colab-judge reads its log, so it is opt-in:
	// an unset or unknown value means "off".
	return raw === "off" || raw === "shadow" || raw === "primary" ? raw : "off";
}

export function defaultShadowLogFile(): string {
	const mem = process.env.XIEGENT_MEMORY_HOME?.trim() || path.join(os.homedir(), ".xiegent", "memory");
	return path.join(path.dirname(mem), "colab-judge-shadow.jsonl");
}

function deriveCaller(context: unknown): string {
	const questions = isRecord(context) && isRecord(context.questions) ? context.questions : undefined;
	const keys = questions ? Object.keys(questions).sort() : [];
	return keys.length > 0 ? keys.join(",") : "unknown";
}

function withUnreffedTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => reject(new Error(`Colab judge timed out after ${ms}ms`)), ms);
			timer.unref?.();
		}),
	]).finally(() => {
		if (timer !== undefined) clearTimeout(timer);
	});
}

function sanitizeLoggedAnswers(answers: unknown): Record<string, unknown> {
	if (!isRecord(answers)) return {};
	const out: Record<string, unknown> = {};
	for (const [id, raw] of Object.entries(answers)) {
		if (!isRecord(raw)) continue;
		if (raw.type === "bool" && typeof raw.probability === "number") {
			out[id] = { type: "bool", probability: raw.probability };
		} else if (raw.type === "choice" && typeof raw.choice === "string") {
			out[id] = {
				type: "choice",
				choice: raw.choice,
				...(isRecord(raw.probabilities) ? { probabilities: raw.probabilities } : {}),
				...(typeof raw.confidence === "number" ? { confidence: raw.confidence } : {}),
			};
		} else if (raw.type === "score" && typeof raw.score === "number") {
			out[id] = {
				type: "score",
				score: raw.score,
				...(typeof raw.confidence === "number" ? { confidence: raw.confidence } : {}),
			};
		}
	}
	return out;
}

function computeAgree(
	context: unknown,
	jevRes: any,
	colabAnswers: Record<string, any> | null,
): boolean | null {
	if (!isRecord(jevRes) || jevRes.stopReason !== "stop" || !isRecord(jevRes.answers) || !colabAnswers) {
		return null;
	}
	const questions = isRecord(context) && isRecord(context.questions) ? context.questions : undefined;
	const entries = questions ? Object.entries(questions) : [];
	if (entries.length === 0) return null;

	for (const [id, q] of entries) {
		const ja = jevRes.answers[id];
		const ca = colabAnswers[id];
		if (!isRecord(ja) || !isRecord(ca)) return null;
		const qType = isRecord(q) ? q.type : undefined;
		if (qType === "choice") {
			if (typeof ja.choice !== "string" || typeof ca.choice !== "string") return null;
			if (ja.choice !== ca.choice) return false;
		} else if (qType === "score") {
			if (typeof ja.score !== "number" || typeof ca.score !== "number") return null;
			const criteria = isRecord(q) ? q.criteria : undefined;
			let span = 1;
			if (Array.isArray(criteria) && criteria.length > 0) {
				span = Math.max(1, criteria.length - 1);
			} else if (isRecord(q) && typeof q.max === "number" && typeof q.min === "number" && q.max > q.min) {
				span = q.max - q.min;
			}
			if (Math.abs(ja.score - ca.score) > span * 0.2) return false;
		} else {
			if (typeof ja.probability !== "number" || typeof ca.probability !== "number") return null;
			if ((ja.probability >= 0.5) !== (ca.probability >= 0.5)) return false;
		}
	}
	return true;
}

function appendShadowLogLine(logFile: string, entry: Record<string, unknown>): void {
	try {
		const line = `${JSON.stringify(entry)}\n`;
		fs.mkdirSync(path.dirname(logFile), { recursive: true });
		const st = fs.statSync(logFile, { throwIfNoEntry: false });
		if (st && st.isFile() && st.size > 0 && st.size + Buffer.byteLength(line, "utf8") > SHADOW_LOG_MAX_BYTES) {
			const backup = `${logFile}.1`;
			try {
				fs.rmSync(backup, { force: true });
				fs.renameSync(logFile, backup);
			} catch {
				/* another worker may have just rotated it */
			}
		}
		fs.appendFileSync(logFile, line, { encoding: "utf8", mode: 0o600 });
	} catch {
		/* shadow logging is fail-open and silent */
	}
}

function resolveClient(opts: ClassifyJevOptions | undefined, mode: ColabJudgeMode): ColabJudgeClient {
	if (opts?.colabClient) return opts.colabClient;
	const csearchHome = opts?.csearchHome;
	let route: ColabJudgeRoute | undefined;
	// Loopback first; a browser tunnel only ever serves shadow mode, never primary.
	const pick = (): ColabJudgeRoute | undefined => {
		if (getColabOnlineBus().isOnline && loadColabSession({ csearchHome }).ok) return "loopback";
		if (mode === "shadow" && hasBrowserJudgeSession({ csearchHome })) return "browser";
		return undefined;
	};
	return {
		isAvailable: () => (route = pick()) !== undefined,
		route: () => route ?? "loopback",
		postJudge: (req, callOpts) => {
			const postOpts = { csearchHome: callOpts?.csearchHome ?? csearchHome, timeoutMs: callOpts?.timeoutMs };
			return route === "browser" ? postBrowserJudge(req, postOpts) : postJudge(req, postOpts);
		},
	};
}

async function callColabJudge(
	client: ColabJudgeClient,
	context: unknown,
	timeoutMs: number,
	csearchHome?: string,
	signal?: AbortSignal,
	reasonOnly = false,
): Promise<{ ok: true; answers: Record<string, any>; model: string; body: Record<string, unknown> } | { ok: false; error: string }> {
	// postBrowserJudge never throws, so before parseAnswers only the timer can reject.
	let stage = "timeout";
	try {
		const req = prepareColabJudgeRequest(context);
		const res = await withUnreffedTimeout(
			client.postJudge(req, { timeoutMs, csearchHome, signal }),
			timeoutMs,
		);
		if (!res || !res.ok) {
			if (reasonOnly) return { ok: false, error: res?.reason ?? "network" };
			return { ok: false, error: scrubColabText(res?.error ?? res?.reason ?? "colab judge failed", undefined, 200) };
		}
		stage = "bad-json-response";
		const answers = parseAnswers(res.body?.answers, context, "Colab judge");
		const model = typeof res.body?.model === "string" ? res.body.model : "Qwen/Qwen3-Reranker-4B";
		return { ok: true, answers, model, body: res.body };
	} catch (e: any) {
		// A browser route logs the reason only: parseAnswers text names fields the server chose.
		return { ok: false, error: reasonOnly ? stage : scrubColabText(e?.message ?? String(e), undefined, 200) };
	}
}

async function runJevChain(registry: ClassifierRegistry, context: unknown, options?: unknown): Promise<any> {
	let last: any = { answers: {}, stopReason: "error", errorMessage: "no Jev classifier is registered" };
	for (const [provider, id] of JEV_CHAIN) {
		const model = registry.findOfType("classifier", provider, id);
		if (!model) continue;
		let res: any;
		try {
			res = await registry.classify(model, context, options);
		} catch (e: any) {
			res = { answers: {}, stopReason: "error", errorMessage: e?.message ?? String(e) };
		}
		res = { ...res, provider: `${provider}/${id}` };
		if (res.stopReason !== "error") return res; // success, or aborted by the caller
		last = res;
	}
	return last;
}

/** Returns the first successful result with `provider` ("provider/id") added, else the last failure. */
export async function classifyJev(registry: ClassifierRegistry, context: unknown, options?: unknown): Promise<any> {
	const opts = isRecord(options) ? (options as ClassifyJevOptions) : undefined;
	const mode = resolveColabJudgeMode(opts?.colabMode);
	const now = opts?.now ?? Date.now;
	const client = resolveClient(opts, mode);
	// Asked only in the modes that call Colab: the default probe reads the session file.
	const available = (): boolean => (client.isAvailable ? client.isAvailable() : true);

	if (mode === "primary") {
		if (opts?.signal?.aborted) {
			return { answers: {}, stopReason: "aborted", errorMessage: "aborted" };
		}
		if (available()) {
			// Half of the caller's budget, so a stalled Colab still leaves time for the Jev fallback.
			const timeoutMs =
				typeof opts?.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
					? Math.min(COLAB_JUDGE_TIMEOUT_MS, Math.max(1, Math.floor(opts.timeoutMs / 2)))
					: COLAB_JUDGE_TIMEOUT_MS;
			const colabRes = await callColabJudge(client, context, timeoutMs, opts?.csearchHome, opts?.signal);
			if (opts?.signal?.aborted) {
				return { answers: {}, stopReason: "aborted", provider: COLAB_PRIMARY_PROVIDER, errorMessage: "aborted" };
			}
			if (colabRes.ok) {
				return {
					api: "colab-judge",
					provider: COLAB_PRIMARY_PROVIDER,
					model: colabRes.model,
					answers: colabRes.answers,
					stopReason: "stop",
					timestamp: now(),
				};
			}
		}
		return runJevChain(registry, context, options);
	}

	if (mode === "shadow" && !opts?.signal?.aborted && available()) {
		const startMs = now();
		const logFile = opts?.shadowLogFile ?? defaultShadowLogFile();
		const caller =
			typeof opts?.caller === "string" && opts.caller.trim() !== "" ? opts.caller : deriveCaller(context);
		const questionIds =
			isRecord(context) && isRecord(context.questions) ? Object.keys(context.questions) : [];

		const route = client.route?.() ?? "loopback";
		const colabPromise = callColabJudge(
			client,
			context,
			route === "browser" ? COLAB_BROWSER_JUDGE_TIMEOUT_MS : COLAB_JUDGE_TIMEOUT_MS,
			opts?.csearchHome,
			undefined,
			route === "browser",
		).then((outcome) => ({ outcome, colabMs: Math.max(0, Math.round(now() - startMs)) }));

		const jevRes = await runJevChain(registry, context, options);
		const jevMs = Math.max(0, Math.round(now() - startMs));

		void colabPromise
			.then(({ outcome, colabMs }) => {
				if (jevRes?.stopReason === "aborted") return;
				const colabLogged = outcome.ok ? sanitizeLoggedAnswers(outcome.answers) : null;
				const agree = computeAgree(context, jevRes, outcome.ok ? outcome.answers : null);
				appendShadowLogLine(logFile, {
					ts: new Date(now()).toISOString(),
					caller,
					questionIds,
					jev: jevRes?.stopReason === "stop" ? sanitizeLoggedAnswers(jevRes.answers) : {},
					colab: colabLogged,
					agree,
					jevMs,
					colabMs,
					route,
					colabError: outcome.ok ? null : outcome.error,
				});
			})
			.catch(() => {});

		return jevRes;
	}

	return runJevChain(registry, context, options);
}
