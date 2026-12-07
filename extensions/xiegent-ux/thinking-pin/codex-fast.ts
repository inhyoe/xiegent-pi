/**
 * Codex fast mode for every GPT request that goes through pi's openai-codex provider (ChatGPT plan accounts).
 *
 * Codex's "fast" service tier is the request value `priority` (developers.openai.com/codex/config-reference,
 * `service_tier`: "fast maps to the request value priority"). pi-bolt's codex provider sends `body.service_tier` only
 * from a stream option that no setting fills, so this adds it to the payload in `before_provider_request`. Fast uses the
 * plan's usage faster (pi prices it at 2x, 2.5x for gpt-5.5). `XIEGENT_CODEX_FAST=off` turns it off.
 *
 * Only the active model's own codex request is touched: the active model's api must be openai-codex-responses and the
 * payload must be a Responses body for that same model id. A payload that already names a service tier is left alone.
 */
import { isOff } from "../../shared/flags.ts";

export const CODEX_FAST_ENV = "XIEGENT_CODEX_FAST";
export const CODEX_API = "openai-codex-responses";
export const CODEX_FAST_TIER = "priority";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The payload with `service_tier: "priority"`, or undefined when it is not the active codex model's request. */
export function withCodexFast(payload: unknown, model: unknown, env: NodeJS.ProcessEnv = process.env): Record<string, unknown> | undefined {
	if (isOff(CODEX_FAST_ENV, env)) return undefined;
	if (!isRecord(model) || model.api !== CODEX_API || typeof model.id !== "string") return undefined;
	if (!isRecord(payload) || payload.model !== model.id || !Array.isArray(payload.input)) return undefined;
	if (payload.service_tier !== undefined) return undefined;
	return { ...payload, service_tier: CODEX_FAST_TIER };
}
