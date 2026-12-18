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
	armRemoteAsk,
	DEFAULT_SEND_TIMEOUT_MS,
	HUB_TEXT,
	MAX_BODY_BYTES,
	QUESTION_HUB_ENV,
	RECENT_HASH_TTL_MS,
	buildSubject,
	extractDecisionRequests,
	formatAskUserQuestions,
	formatQuestionBody,
	formatStatusBody,
	hasOrcaTerminalHandle,
	hashQuestion,
	isDesignGateQuestion,
	isOrcaMailPrompt,
	isProjectExcluded,
	isQuestionHubActive,
	newQuestionId,
	parseAskUserInput,
	remoteAskIdentity,
	resolveAgentDir,
	resolveOrcaSendBin,
	resolveQuestionHubSettings,
	sendQuestionToOrca,
	type AskUserQuestion,
	type ExecOrcaSend,
	type OrcaSendResult,
	type RemoteQuestion,
	type QuestionHubFs,
	type QuestionSource,
	type RemoteAskHandle,
	type Resolution,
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
	/** Interval of the remote answer check while an ask_user popup is open. */
	pollMs?: number;
}

/** One relayed ask_user call, from tool_call until its result. */
interface AskRecord {
	toolCallId?: string;
	bot: string;
	cwd: string;
	questionId: string;
	questions: AskUserQuestion[];
	outcomes: Map<number, Resolution>;
	bridge?: RemoteAskHandle;
	/** Whether the bot got this question id; a status for it waits for (and needs) a successful relay. */
	relayed: boolean | Promise<boolean>;
}

/** Decision requests relayed at the end of a run and not yet answered. */
interface DecisionRecord {
	relayed: boolean | Promise<boolean>;
	bot: string;
	cwd: string;
	questionId: string;
	items: { title: string; hash: string }[];
}

const MAX_OPEN_DECISIONS = 32;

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
		// Mail delivered mid-run suppresses decisions without changing ask_user deduplication.
		let receivedOrcaMail = false;
		// Set by an `input` the owner typed (or sent from Telegram); the next before_agent_start consumes it.
		let ownerInput = false;
		// Ordered question keys of recently relayed ask_user calls -> the id the bot already has for them.
		const recentAsks = new Map<string, { questionId: string; at: number; relayed: boolean | Promise<boolean> }>();
		let finished: string | undefined;
		const resetRun = () => {
			sentInRun = new Set<string>();
			fromOrcaMail = false;
			receivedOrcaMail = false;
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
		): boolean | Promise<boolean> => {
			const bin = resolveBin(env, platform);
			if (!bin) return false;
			const ledger = sentInRun;
			const generation = session;
			const marker = Symbol("question-relay");
			for (const key of keys) {
				let pending = inFlight.get(key);
				if (!pending) inFlight.set(key, pending = new Set());
				pending.add(marker);
			}
			const complete = (result: OrcaSendResult): boolean => {
				if (generation !== session) return false;
				for (const key of keys) {
					const pending = inFlight.get(key);
					if (pending?.delete(marker) && pending.size === 0) inFlight.delete(key);
				}
				if (result.ok) remember(keys, now(), ledger);
				return result.ok;
			};
			const result = sendQuestionToOrca({
				bin, bot, subject: buildSubject(path.basename(cwd) || cwd, headline), body,
				timeoutMs, exec: opts.exec, tmpRoot: opts.tmpRoot,
			});
			if (result instanceof Promise) {
				// Never wait on the CLI in a tool or settle hook: native input and status are independent.
				return result.then(complete, () => complete({ ok: false, reason: "exec-failed" })).catch(() => false);
			}
			return complete(result);
		};
		/** Run `then` only once the question relay succeeded: a status never precedes its question. */
		const whenSent = (relayed: boolean | Promise<boolean>, then: () => void) => {
			const generation = session;
			if (relayed instanceof Promise) void relayed.then((ok) => { if (ok && generation === session) then(); }).catch(() => {});
			else if (relayed) then();
		};

		/** Do not record a later question as sent when a long first one would truncate it out of the same body. */
		const relayBatch = (
			bot: string, cwd: string, source: QuestionSource, parts: { headline: string; text: string; keys: string[] }[],
			locale = language(), extra: { questionId?: string; remoteAnswer?: boolean; remoteQuestions?: readonly RemoteQuestion[] } = {},
		): boolean | Promise<boolean> => {
			if (!parts.length) return false;
			const results: (boolean | Promise<boolean>)[] = [];
			// Use one language snapshot for both the byte budget and every body in this batch.
			const terminalHandle = (env.ORCA_TERMINAL_HANDLE ?? "").trim();
			const body = (questionText: string) =>
				formatQuestionBody({ cwd, source, questionText, terminalHandle, language: locale, ...extra });
			const budget = MAX_BODY_BYTES - Buffer.byteLength(body(""));
			let batch: typeof parts = [];
			let bytes = 0;
			const flush = () => {
				if (!batch.length) return;
				results.push(relay(bot, cwd, batch[0].headline, body(batch.map(p => p.text).join("\n\n")), batch.flatMap(p => p.keys)));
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
			return results.some((r) => r instanceof Promise)
				? Promise.all(results).then((all) => all.every(Boolean), () => false)
				: results.every(Boolean);
		};

		/** Tell the bot a relayed question was answered in Pi, so its card does not wait for a reply. */
		const sendStatus = (
			bot: string, cwd: string, source: QuestionSource, questionId: string,
			items: { title: string; hash: string; resolution: Resolution }[],
		) => {
			const bin = resolveBin(env, platform);
			if (!bin || !items.length) return;
			const locale = language();
			const terminalHandle = (env.ORCA_TERMINAL_HANDLE ?? "").trim();
			const body = formatStatusBody({ cwd, source, questionId, items, terminalHandle, language: locale });
			const subject = buildSubject(path.basename(cwd) || cwd, `${HUB_TEXT[locale].resolved}: ${items[0].title}`);
			const result = sendQuestionToOrca({
				bin, bot, subject, body, timeoutMs, exec: opts.exec, tmpRoot: opts.tmpRoot, type: "status",
			});
			if (result instanceof Promise) void result.catch(() => {});
		};
		const askHash = (q: AskUserQuestion) => hashQuestion(formatAskUserQuestions([q]));
		let asking: AskRecord | undefined;
		let openDecisions: DecisionRecord[] = [];
		const dropAsk = () => {
			const record = asking;
			asking = undefined;
			try { record?.bridge?.dispose(); } catch { /* restoring the UI must not break the session */ }
		};
		const markAsk = (data: any, resolution: Resolution) => {
			const record = asking;
			if (!record) return;
			const total = record.questions.length;
			const batch = data?.batch;
			let index = Number.isInteger(batch?.index) && batch.total === total ? batch.index : -1;
			if (index < 0) {
				const text = typeof data?.question === "string" ? data.question.trim() : "";
				index = record.questions.findIndex((q) => q.question === text);
			}
			if (index < 0 && total === 1 && data?.question === undefined) index = 0;
			if (index >= 0 && index < total) record.outcomes.set(index, resolution);
		};
		/** tool_result (or tool_execution_end) of the relayed ask_user: one status unless a remote answer closed it. */
		const finishAsk = (event: any) => {
			const record = asking;
			if (!record) return;
			if (record.toolCallId && typeof event?.toolCallId === "string" && event.toolCallId !== record.toolCallId) return;
			dropAsk();
			// Once the bot's card for this id is closed (remote answer or status), an identical later call needs a fresh mail.
			const forget = () => { for (const [key, entry] of recentAsks) if (entry.questionId === record.questionId) recentAsks.delete(key); };
			// Forget at once (even while the relay is in flight); only the status itself waits for the relay.
			if (record.bridge?.resolvedRemotely) return forget();
			if (resolveActive(record.cwd)?.bot !== record.bot) return;
			const details = event?.details ?? event?.result?.details;
			const answers: any[] | undefined = Array.isArray(details?.answers) ? details.answers : undefined;
			// A blocked call or a waiting update (cancelled: false, response: null) isn't a cancellation.
			const items = record.questions.flatMap((q, i) => {
				let resolution = record.outcomes.get(i);
				if (!resolution) {
					const status = answers?.[i]?.status;
					const single = !answers && details?.cancelled === false && details?.response;
					if (status === "skipped") resolution = "skipped";
					else if (status === "answered" || single) resolution = "answered";
					else if (details?.cancelled === true) resolution = "cancelled";
					else return [];
				}
				return [{ title: q.question, hash: askHash(q), resolution }];
			});
			if (!items.length) return;
			forget();
			whenSent(record.relayed, () => sendStatus(record.bot, record.cwd, "ask_user", record.questionId, items));
		};
		const events = (pi as { events?: { on?: (name: string, fn: (data: unknown) => void) => unknown } }).events;
		events?.on?.("ask:answered", (data) => { try { markAsk(data, "answered"); } catch { /* status falls back to details */ } });
		events?.on?.("ask:cancelled", (data) => { try { markAsk(data, "cancelled"); } catch { /* status falls back to details */ } });

		pi.on("session_start", () => {
			session++; resetRun(); recent.clear(); recentAsks.clear(); inFlight.clear(); dropAsk(); openDecisions = []; ownerInput = false;
		});
		pi.on("input", (event: any) => {
			const source = event?.source;
			ownerInput = source === "interactive" || source === "rpc"
				|| (source === "extension" && typeof event?.text === "string" && event.text.startsWith("[telegram] "));
		});
		pi.on("session_shutdown", () => { dropAsk(); openDecisions = []; });
		pi.on("before_agent_start", (event: any) => {
			const typed = ownerInput;
			ownerInput = false;
			resetRun();
			fromOrcaMail = isOrcaMailPrompt(event?.prompt);
			// The owner typed in this terminal: the decision cards relayed earlier are answered here, not by mail.
			// Custom messages (background completions) and extension-sent prompts are not the owner.
			if (fromOrcaMail || !typed || event?.messageType !== "user" || !openDecisions.length) return;
			const open = openDecisions;
			openDecisions = [];
			for (const decision of open) {
				try {
					whenSent(decision.relayed, () => {
						if (resolveActive(decision.cwd)?.bot !== decision.bot) return;
						sendStatus(decision.bot, decision.cwd, "decision_request", decision.questionId,
							decision.items.map((item) => ({ ...item, resolution: "owner-input" as const })));
					});
				} catch { /* the next decision still gets its notice */ }
			}
		});
		pi.on("message_start", ({ message }) => {
			if (message.role === "user" && isOrcaMailPrompt(extractMessageText(message.content))) receivedOrcaMail = true;
		});
		pi.on("tool_result", (event: any) => {
			try { if (event?.toolName === "ask_user") finishAsk(event); } catch { /* never change the native result */ }
		});
		pi.on("tool_execution_end", (event: any) => {
			try { if (event?.toolName === "ask_user") finishAsk(event); } catch { /* blocked or aborted calls end here */ }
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
				const questions = parseAskUserInput(event.input);
				if (!questions.length) return;
				const time = now();
				// Keep the existing deduplication key independent of the display language.
				const askKey = (q: AskUserQuestion) => targetKey(bot, cwd, "ask_user", formatAskUserQuestions([q]));
				const keys = questions.map(askKey);
				const listKey = JSON.stringify([keys, remoteAskIdentity(event.input, agentDir)]);
				const mustRelay = keys.some((key) => !wasSent(key, time));
				// The same call echoed back while its relay runs or within the TTL: re-arm with the id the bot has (or is
				// about to get) and wait on that same relay, instead of a new mail.
				const previous = recentAsks.get(listKey);
				const reuse = !mustRelay && previous && time >= previous.at && time - previous.at <= RECENT_HASH_TTL_MS ? previous : undefined;
				const locale = language();
				dropAsk();
				const questionId = reuse?.questionId ?? newQuestionId();
				let bridge: RemoteAskHandle | undefined;
				try {
					bridge = armRemoteAsk({
						ui: ctx?.ui, agentDir, terminal: (env.ORCA_TERMINAL_HANDLE ?? "").trim(), input: event.input, questionId, cwd,
						pollMs: opts.pollMs,
					});
				} catch {
					bridge = undefined;
				}
				const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
				// Any new question, or an armed popup whose id the bot does not have yet, relays the whole call with its
				// original numbering, so the CLI's --q/--option match the popup.
				const relayed = reuse ? reuse.relayed : !mustRelay && !bridge ? false : relayBatch(bot, cwd, "ask_user", questions.map((q, i) => ({
					headline: q.question,
					text: `${questions.length > 1 ? `Q${i + 1}. ` : ""}${formatAskUserQuestions([q], locale)}`,
					keys: [keys[i], targetKey(bot, cwd, "decision", decisionText(q.question))],
				})), locale, { questionId, remoteAnswer: bridge !== undefined, remoteQuestions: bridge?.questions });
				asking = { toolCallId, bot, cwd, questionId, questions, outcomes: new Map(), bridge, relayed };
				if (!reuse && relayed !== false) {
					// Recorded when the relay starts, so an identical call reopened while it is in flight keeps this id.
					const entry = { questionId, at: time, relayed };
					recentAsks.delete(listKey);
					recentAsks.set(listKey, entry);
					if (recentAsks.size > MAX_RECENT_QUESTIONS) recentAsks.delete(recentAsks.keys().next().value as string);
					if (relayed instanceof Promise) {
						void relayed.then((ok) => {
							if (recentAsks.get(listKey) !== entry) return;
							if (ok) entry.at = now();
							else recentAsks.delete(listKey); // the bot never got this id
						}).catch(() => {});
					}
				}
			} catch {
				// Best-effort mirror only. Success/failure both leave the native question and its hooks intact.
			}
		});

		pi.on("agent_settled", (event: any, ctx: any) => {
			const assistant = finished;
			finished = undefined;
			try {
				if (fromOrcaMail || receivedOrcaMail || event?.aborted === true || !assistant) return;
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
				if (!pending.size) return;
				const questionId = newQuestionId();
				const relayed = relayBatch(bot, cwd, "decision_request", [...pending].map(([key, text]) => ({
					headline: text.split("\n")[0], text, keys: [key],
				})), language(), { questionId });
				if (relayed === false) return;
				const record: DecisionRecord = {
					bot, cwd, questionId, relayed,
					items: [...pending.values()].map((text) => ({ title: text.split("\n")[0], hash: hashQuestion(decisionText(text)) })),
				};
				// Keep an owner reply that arrives during the send. Its status still waits for success.
				openDecisions.push(record);
				if (openDecisions.length > MAX_OPEN_DECISIONS) openDecisions = openDecisions.slice(-MAX_OPEN_DECISIONS);
				if (relayed instanceof Promise) void relayed.then((ok) => {
					if (!ok) openDecisions = openDecisions.filter((d) => d !== record);
				});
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
