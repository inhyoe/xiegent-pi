/**
 * xiegent-question-hub: Orca 안에서 실행 중인 로컬 pi 리드 세션이 사용자 질문(`ask_user` 또는
 * `agent_settled`의 `결정 요청:`)을 만나면 opt-in 설정된 Orca 봇으로 전달한다.
 *
 * 공개 기본값은 꺼짐(`XIEGENT_ORCA_QUESTION_BOT` 또는 `<agentDir>/xiegent-question-hub.json`의 `bot`이
 * 유효할 때만 활성). 실패 시 예외를 삼키고 stderr 출력을 내지 않으며 로컬 흐름으로 안전 폴백한다.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "../../shared/flags.ts";
import { isOrcaAvailable } from "../../shared/orca-install.ts";
import { isOrcaWorker } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import {
	DEFAULT_SEND_TIMEOUT_MS,
	QUESTION_HUB_ENV,
	RECENT_HASH_TTL_MS,
	buildAskUserBlockReason,
	buildSubject,
	extractDecisionRequest,
	formatAskUserQuestions,
	formatQuestionBody,
	hasOrcaTerminalHandle,
	hashQuestion,
	isDesignGateQuestion,
	isOrcaMailPrompt,
	isQuestionHubActive,
	parseAskUserInput,
	resolveAgentDir,
	resolveOrcaSendBin,
	resolveQuestionBot,
	sendQuestionToOrca,
	type ExecOrcaSend,
	type QuestionHubFs,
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

function lastBranchRoleText(ctx: any, role: "assistant" | "user"): string | undefined {
	try {
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			const msg = entry?.type === "message" ? entry.message : entry;
			if (msg?.role !== role) continue;
			if (role === "assistant" && (msg.stopReason === "error" || msg.stopReason === "aborted")) continue;
			const text = extractMessageText(msg.content);
			if (text.trim()) return text;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/**
 * 현재 턴(마지막 user 메시지 이후)의 정상 assistant 응답 텍스트. user를 만나면 멈추므로
 * 중단·오류로 끝난 턴이 이전 턴의 응답(예: 이미 보낸 `결정 요청:`)으로 거슬러 올라가지 않는다.
 */
function currentTurnAssistantText(ctx: any): string | undefined {
	try {
		const branch = ctx?.sessionManager?.getBranch?.();
		if (!Array.isArray(branch)) return undefined;
		for (let i = branch.length - 1; i >= 0; i--) {
			const entry = branch[i];
			const msg = entry?.type === "message" ? entry.message : entry;
			if (msg?.role === "user") return undefined;
			if (msg?.role !== "assistant") continue;
			if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;
			const text = extractMessageText(msg.content);
			if (text.trim()) return text;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export function questionHubExtension(opts: QuestionHubOptions = {}) {
	const env = opts.env ?? process.env;
	const platform = opts.platform ?? process.platform;
	const home = opts.home ?? os.homedir();
	const agentDir = opts.agentDir ?? resolveAgentDir(env, home);
	const files: QuestionHubFs = opts.fs ?? {
		readFileSync: (filePath, encoding) => fs.readFileSync(filePath, encoding),
	};
	const orcaAvailable = opts.orcaAvailable ?? (() => isOrcaAvailable(env, platform));
	const resolveBin = opts.resolveBin ?? ((e, p) => resolveOrcaSendBin(e, p));
	const timeoutMs = opts.timeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
	const now = opts.now ?? (() => Date.now());

	const recentHashes = new Map<string, number>();

	const pruneHashes = (ts: number): void => {
		for (const [k, at] of recentHashes) {
			if (ts - at > RECENT_HASH_TTL_MS) recentHashes.delete(k);
		}
	};

	const recordHashes = (texts: readonly string[]): void => {
		const ts = now();
		pruneHashes(ts);
		for (const text of texts) {
			if (text.trim()) recentHashes.set(hashQuestion(text), ts);
		}
	};

	const wasRecentlySent = (texts: readonly string[]): boolean => {
		const ts = now();
		pruneHashes(ts);
		return texts.some((text) => {
			if (!text.trim()) return false;
			const at = recentHashes.get(hashQuestion(text));
			return at !== undefined && ts - at <= RECENT_HASH_TTL_MS;
		});
	};

	const resolveActiveBot = (): string | undefined => {
		if (taskDepth(env) >= 1) return undefined;
		if (isOrcaWorker(env)) return undefined;
		if (isOff(QUESTION_HUB_ENV, env)) return undefined;
		if (!hasOrcaTerminalHandle(env)) return undefined;
		if (!orcaAvailable()) return undefined;
		return resolveQuestionBot(env, agentDir, files);
	};

	return (pi: ExtensionAPI): void => {
		if (!isQuestionHubActive(env, { agentDir, home, platform, orcaAvailable, fs: files })) return;

		let forwardedInTurn = false;
		let lastPrompt: string | undefined;

		pi.on("before_agent_start", (event: any) => {
			try {
				forwardedInTurn = false;
				lastPrompt = typeof event?.prompt === "string" ? event.prompt : undefined;
			} catch {
				// 무시한다.
			}
		});

		pi.on("tool_call", (event: any, ctx: any) => {
			try {
				if (event?.toolName !== "ask_user") return undefined;
				const bot = resolveActiveBot();
				if (!bot) return undefined;
				const questions = parseAskUserInput(event.input);
				if (questions.length === 0) return undefined;
				const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() !== "" ? ctx.cwd : process.cwd();
				if (isDesignGateQuestion(event.input, cwd)) return undefined;
				const bin = resolveBin(env, platform);
				if (!bin) return undefined;

				const questionText = formatAskUserQuestions(questions);
				const summary = lastBranchRoleText(ctx, "assistant");
				const projectName = path.basename(cwd) || cwd;
				const subject = buildSubject(projectName, questions[0].question);
				const body = formatQuestionBody({
					cwd,
					terminalHandle: (env.ORCA_TERMINAL_HANDLE ?? "").trim(),
					source: "ask_user",
					questionText,
					summary,
				});
				const res = sendQuestionToOrca({
					bin,
					bot,
					subject,
					body,
					timeoutMs,
					exec: opts.exec,
					tmpRoot: opts.tmpRoot,
				});
				if (!res.ok) return undefined;

				forwardedInTurn = true;
				recordHashes([questionText, ...questions.map((q) => q.question)]);
				return { block: true, reason: buildAskUserBlockReason(bot, res.messageId) };
			} catch {
				// 실패 시 로컬 TUI ask_user로 안전 폴백한다(stderr 출력 없음).
				return undefined;
			}
		});

		pi.on("agent_settled", (event: any, ctx: any) => {
			try {
				const alreadyForwarded = forwardedInTurn;
				forwardedInTurn = false;
				const promptForTurn = lastPrompt ?? lastBranchRoleText(ctx, "user");
				lastPrompt = undefined;

				if (event?.aborted === true) return;
				if (alreadyForwarded) return;
				const bot = resolveActiveBot();
				if (!bot) return;
				const assistant = currentTurnAssistantText(ctx);
				if (!assistant) return;
				const decision = extractDecisionRequest(assistant);
				if (!decision) return;
				const firstLine = decision.split("\n")[0] ?? decision;
				if (isOrcaMailPrompt(promptForTurn) && wasRecentlySent([decision, firstLine])) return;

				const bin = resolveBin(env, platform);
				if (!bin) return;
				const cwd = typeof ctx?.cwd === "string" && ctx.cwd.trim() !== "" ? ctx.cwd : process.cwd();
				const projectName = path.basename(cwd) || cwd;
				const subject = buildSubject(projectName, firstLine);
				const body = formatQuestionBody({
					cwd,
					terminalHandle: (env.ORCA_TERMINAL_HANDLE ?? "").trim(),
					source: "decision_request",
					questionText: decision,
					summary: assistant,
				});
				const res = sendQuestionToOrca({
					bin,
					bot,
					subject,
					body,
					timeoutMs,
					exec: opts.exec,
					tmpRoot: opts.tmpRoot,
				});
				if (res.ok) recordHashes([decision, firstLine]);
			} catch {
				// 발송 실패는 조용히 무시한다(stderr 출력 없음).
			}
		});
	};
}

export default function xiegentQuestionHub(pi: ExtensionAPI) {
	questionHubExtension()(pi);
}
