import { findUserAnchor } from "../continue/continue.ts";
import { branchMessages, isTelegramPrompt, lastUserText } from "../replycheck/replycheck.ts";

export const LEAD429_STATE_KEY = Symbol.for("xiegent.lead429.v1");
export const RESUME_BODY = "The previous request stopped due to a provider rate limit (429). Do not repeat already completed work; continue from where it stopped.";
export const RESUME_MESSAGE = "<xiegent-lead429>" + RESUME_BODY + "</xiegent-lead429>";
export const WAIT_MAX_MS = 600_000, WAIT_MARGIN_MS = 5_000, STREAK_MAX = 2, TOTAL_MAX = 20;

export interface StopInfo {
	provider: string;
	modelId: string;
	timestamp?: number;
	retryAfterMs?: number;
}

export function stopFromBranch(branch: unknown): StopInfo | undefined {
	const messages = branchMessages(branch);
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (!message || typeof message !== "object" || Array.isArray(message)) continue;
		const { role, stopReason, errorMessage, provider, model, timestamp, retryAfterMs } = message as Record<string, unknown>;
		if (typeof role !== "string") continue;
		if (role !== "assistant" || stopReason !== "error" || typeof errorMessage !== "string" || !/^\s*429(?!\d)/.test(errorMessage)
			|| typeof provider !== "string" || !provider || typeof model !== "string" || !model) return undefined;
		const stop: StopInfo = { provider, modelId: model };
		if (typeof timestamp === "number" && Number.isFinite(timestamp)) stop.timestamp = timestamp;
		if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) stop.retryAfterMs = retryAfterMs;
		return stop;
	}
	return undefined;
}

export function resetAtOf(stop: StopInfo, now: number): number | undefined {
	return stop.retryAfterMs === undefined ? undefined : (stop.timestamp ?? now) + stop.retryAfterMs;
}

export function anchorBlocksResume(messages: unknown[]): boolean {
	const anchor = findUserAnchor(messages);
	return !anchor || isTelegramPrompt(anchor.text) || isTelegramPrompt(lastUserText(messages));
}

export type Decision = { kind: "wait"; delayMs: number; resumeAt: number }
	| { kind: "stop"; reason: "unknown-reset" | "too-long" | "total-cap" | "streak-cap"; resetAt?: number };

export function decideResume({ now, stop, streak, total }: { now: number; stop: StopInfo; streak: number; total: number }): Decision {
	const resetAt = resetAtOf(stop, now);
	if (resetAt === undefined) return { kind: "stop", reason: "unknown-reset" };
	if (resetAt - now > WAIT_MAX_MS) return { kind: "stop", reason: "too-long", resetAt };
	if (total >= TOTAL_MAX) return { kind: "stop", reason: "total-cap", resetAt };
	if (streak >= STREAK_MAX) return { kind: "stop", reason: "streak-cap", resetAt };
	const delayMs = Math.max(0, resetAt - now) + WAIT_MARGIN_MS;
	return { kind: "wait", delayMs, resumeAt: now + delayMs };
}

export function formatUtc(ms: number): string {
	const iso = new Date(ms).toISOString();
	return iso.slice(5, 10) + " " + iso.slice(11, 16) + "Z";
}

export function noticeLine(d: Decision, who: { provider: string; modelId: string }): string {
	const prefix = `[xiegent-lead-429] ${who.provider}/${who.modelId} 한도(429)로 멈춤. `;
	if (d.kind === "wait") return prefix + formatUtc(d.resumeAt) + "쯤 자동으로 이어 갑니다. 끄기: XIEGENT_LEAD_429=off";
	const suffix = " 자동으로 이어 가지 않습니다. 입력이 필요합니다. 끄기: XIEGENT_LEAD_429=off";
	if (d.reason === "unknown-reset" || d.resetAt === undefined) return prefix + "풀리는 시각을 알 수 없어" + suffix;
	const reason = { "too-long": "10분을 넘어", "total-cap": "누적 20회를 다 써서", "streak-cap": "같은 계정 연속 2회를 다 써서" };
	return prefix + formatUtc(d.resetAt) + "에 풀립니다. " + reason[d.reason] + suffix;
}

export interface Lead429State {
	total: number;
	streak: number;
	streakProvider: string | null;
	timer: unknown;
	gen: number;
	pending: { leafId: string; provider: string; modelId: string; fireAt: number } | null;
}

export function lead429State(): Lead429State {
	const slot = globalThis as typeof globalThis & { [LEAD429_STATE_KEY]?: Lead429State };
	const state = slot[LEAD429_STATE_KEY];
	if (state !== null && typeof state === "object") return state;
	return slot[LEAD429_STATE_KEY] = { total: 0, streak: 0, streakProvider: null, timer: null, gen: 0, pending: null };
}
