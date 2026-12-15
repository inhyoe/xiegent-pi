/**
 * xiegent-question-hub: Orca 안에서 실행 중인 로컬 pi 리드 세션이 사용자 질문(`ask_user` 또는
 * `agent_settled`의 `결정 요청:`)을 만나면 opt-in 설정된 Orca 봇으로 전달한다.
 *
 * 공개 기본값은 꺼짐(`XIEGENT_ORCA_QUESTION_BOT` 또는 `<agentDir>/xiegent-question-hub.json`의 `bot`이
 * 유효할 때만 활성). 보조 알림이며 원래 ask_user 및 승인 경로를 바꾸지 않는다.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "../../shared/flags.ts";
import { isOrcaAvailable } from "../../shared/orca-install.ts";
import { isOrcaWorker } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import {
	DEFAULT_SEND_TIMEOUT_MS,
	HUB_TEXT,
	MAX_BODY_BYTES,
	QUESTION_HUB_ENV,
	RECENT_HASH_TTL_MS,
	buildSubject,
	extractDecisionRequests,
	formatAskUserQuestions,
	formatQuestionBody,
	hasOrcaTerminalHandle,
	hashQuestion,
	isDesignGateQuestion,
	isOrcaMailPrompt,
	isProjectExcluded,
	isQuestionHubActive,
	parseAskUserInput,
	resolveAgentDir,
	resolveOrcaSendBin,
	resolveQuestionHubSettings,
	sendQuestionToOrca,
	type AskUserQuestion,
	type ExecOrcaSend,
	type OrcaSendResult,
	type QuestionHubFs,
	type QuestionSource,
} from "./question-hub.ts";

export interface QuestionHubOptions {
	env?: NodeJS.ProcessEnv;
	platform?: string;
	home?: string;
	agentDir?: string;
	fs?: QuestionHubFs;
	orcaAvailable?: () => boolean;
	resolveBin?: (env: NodeJS.ProcessEnv, platform: string) => string | undefined;
	exec?: ExecOrcaSend;
	timeoutMs?: number;
	now?: () => number;
	tmpRoot?: string;
}

function extractMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part: unknown): part is { type: string; text: string } => {
			if (!part || typeof part !== "object") return false;
			const rec = part as Record<string, unknown>;
			return rec.type === "text" && typeof rec.text === "string";
		})
		.map((part) => part.text)
		.join("\n");
}

/** agent_end messages belong to this run, including custom runs without a new user message. */
function finalAssistantText(messages: unknown): string | undefined {
	if (!Array.isArray(messages)) return undefined;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message?.role !== "assistant") continue;
		if (message.stopReason === "error" || message.stopReason === "aborted" || message.stopReason === "length") return undefined;
		return extractMessageText(message.content).trim() || undefined;
	}
	return undefined;
}

const MAX_RECENT_QUESTIONS = 256;
const decisionText = (text: string): string => text.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, "").trim();

export function questionHubExtension(opts: QuestionHubOptions = {}) {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const home = opts.home ?? os.homedir();
	const agentDir = opts.agentDir ?? resolveAgentDir(env, home);
	const language = () => getUiLanguage(agentDir);
	const files: QuestionHubFs = opts.fs ?? {
		readFileSync: (filePath, encoding) => fs.readFileSync(filePath, encoding),
	};
	const orcaAvailable = opts.orcaAvailable ?? (() => isOrcaAvailable(env, platform));
	const resolveBin = opts.resolveBin ?? ((e, p) => resolveOrcaSendBin(e, p));
	const timeoutMs = opts.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
	const now = opts.now ?? (() => Date.now());

	const directory = (ctx: any): string => typeof ctx?.cwd === "string" && ctx.cwd.trim() ? ctx.cwd : process.cwd();
	const resolveActive = (cwd: string) => {
		if (taskDepth(env) >= 1) return undefined;
		if (isOrcaWorker(env)) return undefined;
		if (isOff(QUESTION_HUB_ENV, env)) return undefined;
		if (!hasOrcaTerminalHandle(env)) return undefined;
		if (!orcaAvailable()) return undefined;
		const settings = resolveQuestionHubSettings(env, agentDir, files);
		return settings && !isProjectExcluded(cwd, env, agentDir, files) ? settings : undefined;
	};

	return (pi: ExtensionAPI): void => {
		if (taskDepth(env) >= 1 || isOrcaWorker(env) || !hasOrcaTerminalHandle(env)) return;
		const registered = isQuestionHubActive(env, { agentDir, home, platform, orcaAvailable, fs: files });
		pi.registerCommand("question-hub-status", {
			get description() { return HUB_TEXT[language()].description; },
			handler: async (_args, ctx) => {
				try {
					const cwd = directory(ctx);
					const config = resolveActive(cwd);
					const labels = HUB_TEXT[language()];
					const message = !config
						? isProjectExcluded(cwd, env, agentDir, files)
							? labels.excluded
							: labels.off
						: !registered
							? labels.reload
							: !resolveBin(env, platform)
								? labels.missing
								: labels[config.scope];
					ctx.ui.notify(message, "info");
				} catch { /* Checking status sends nothing. */ }
			},
		});
		if (!registered) return;
		const recent = new Map<string, number>();
		const inFlight = new Map<string, Set<symbol>>();
		let sentInRun = new Set<string>();
		let session = 0;
		let fromOrcaMail = false;
		let finished: string | undefined;
		const resetRun = () => {
			sentInRun = new Set<string>();
			fromOrcaMail = false;
			finished = undefined;
		};
		const targetKey = (bot: string, cwd: string, kind: "ask_user" | "decision", text: string) =>
			JSON.stringify([bot, cwd, env.ORCA_TERMINAL_HANDLE?.trim(), kind, hashQuestion(text)]);
		const wasSent = (key: string, time: number) => {
			const at = recent.get(key);
			return sentInRun.has(key) || inFlight.has(key) || (fromOrcaMail && at !== undefined && time >= at && time - at <= RECENT_HASH_TTL_MS);
		};
		const remember = (keys: string[], time: number, sent: Set<string>) => {
			for (const key of keys) {
				sent.add(key);
				recent.delete(key);
				recent.set(key, time);
			}
			while (recent.size > MAX_RECENT_QUESTIONS) {
				const oldest = recent.keys().next().value;
				if (oldest === undefined) break;
				recent.delete(oldest);
			}
		};

		const relay = (
			bot: string, cwd: string, headline: string, body: string, keys: string[],
		): void => {
			const bin = resolveBin(env, platform);
			if (!bin) return;
			const ledger = sentInRun;
			const generation = session;
			const marker = Symbol("question-relay");
			for (const key of keys) {
				let pending = inFlight.get(key);
				if (!pending) inFlight.set(key, pending = new Set());
				pending.add(marker);
			}
			const complete = (result: OrcaSendResult) => {
				if (generation !== session) return;
				for (const key of keys) {
					const pending = inFlight.get(key);
					if (pending?.delete(marker) && pending.size === 0) inFlight.delete(key);
				}
				if (result.ok) remember(keys, now(), ledger);
			};
			const result = sendQuestionToOrca({
				bin, bot, subject: buildSubject(path.basename(cwd) || cwd, headline), body,
				timeoutMs, exec: opts.exec, tmpRoot: opts.tmpRoot,
			});
			if (result instanceof Promise) {
				// Never wait on the CLI in a tool or settle hook: native input and status are independent.
				void result.then(complete, () => complete({ ok: false, reason: "exec-failed" })).catch(() => {});
			} else complete(result);
		};

		/** Do not record a later question as sent when a long first one would truncate it out of the same body. */
		const relayBatch = (
			bot: string, cwd: string, source: QuestionSource, parts: { headline: string; text: string; keys: string[] }[],
			locale = language(),
		) => {
			if (!parts.length) return;
			// Use one language snapshot for both the byte budget and every body in this batch.
			const terminalHandle = (env.ORCA_TERMINAL_HANDLE ?? "").trim();
			const body = (questionText: string) => formatQuestionBody({ cwd, source, questionText, terminalHandle, language: locale });
			const budget = MAX_BODY_BYTES - Buffer.byteLength(body(""));
			let batch: typeof parts = [];
			let bytes = 0;
			const flush = () => {
				if (!batch.length) return;
				relay(bot, cwd, batch[0].headline, body(batch.map(p => p.text).join("\n\n")), batch.flatMap(p => p.keys));
				batch = [];
				bytes = 0;
			};
			for (const part of parts) {
				const size = Buffer.byteLength(part.text);
				if (batch.length && bytes + 2 + size > budget) flush();
				bytes += size + (batch.length ? 2 : 0);
				batch.push(part);
			}
			flush();
		};

		pi.on("session_start", () => { session++; resetRun(); recent.clear(); inFlight.clear(); });
		pi.on("before_agent_start", (event: any) => {
			resetRun();
			fromOrcaMail = isOrcaMailPrompt(event?.prompt);
		});
		pi.on("agent_end", (event: any) => {
			finished = finalAssistantText(event?.messages);
		});

		pi.on("tool_call", (event: any, ctx: any) => {
			try {
				if (event?.toolName !== "ask_user") return;
				const cwd = directory(ctx);
				const config = resolveActive(cwd);
				if (!config || config.scope !== "all") return;
				const { bot } = config;
				if (isDesignGateQuestion(event.input, cwd)) return;
				const time = now();
				// Keep the existing deduplication key independent of the display language.
				const askKey = (q: AskUserQuestion) => targetKey(bot, cwd, "ask_user", formatAskUserQuestions([q]));
				const pending = new Map<string, AskUserQuestion>();
				for (const question of parseAskUserInput(event.input)) {
					const key = askKey(question);
					if (!wasSent(key, time)) pending.set(key, question);
				}
				const locale = language();
				relayBatch(bot, cwd, "ask_user", [...pending].map(([key, q]) => ({
					headline: q.question, text: formatAskUserQuestions([q], locale),
					keys: [key, targetKey(bot, cwd, "decision", decisionText(q.question))],
				})), locale);
			} catch {
				// Best-effort mirror only. Success/failure both leave the native question and its hooks intact.
			}
		});

		pi.on("agent_settled", (event: any, ctx: any) => {
			const assistant = finished;
			finished = undefined;
			try {
				if (event?.aborted === true || !assistant) return;
				const decisions = extractDecisionRequests(assistant);
				if (!decisions.length) return;
				const cwd = directory(ctx);
				const config = resolveActive(cwd);
				if (!config) return;
				const { bot } = config;
				const time = now();
				const key = (decision: string) => targetKey(bot, cwd, "decision", decisionText(decision));
				const pending = new Map<string, string>();
				for (const decision of decisions) {
					const id = key(decision);
					if (!wasSent(id, time)) pending.set(id, decision);
				}
				relayBatch(bot, cwd, "decision_request", [...pending].map(([key, text]) => ({
					headline: text.split("\n")[0], text, keys: [key],
				})));
			} catch {
				// The decision still appears in the local report even if relay fails.
			} finally {
				resetRun();
			}
		});
	};
}

export default function xiegentQuestionHub(pi: ExtensionAPI) {
	questionHubExtension()(pi);
}
