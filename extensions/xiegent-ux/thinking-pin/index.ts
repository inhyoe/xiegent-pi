/**
 * xiegent-thinking-pin: pins the server-dropped form of Anthropic thinking blocks.
 *
 * pi-ai re-sends signed thinking blocks even after the server reported them dropped
 * (`thinking_dropped`, prefix_binding_mismatch), so the cached prefix flips. This sub
 * remembers dropped blocks by signature (not position) and removes them from later
 * payloads. Signatures and thinking content are never logged or notified.
 * `XIEGENT_THINKING_PIN=off` disables everything.
 *
 * Kept per session: the dropped identities and, for each payload sent since the last
 * assistant reply, only where its droppable blocks sit (never the payload itself). A
 * `thinking_dropped` path is learned only when every such payload that has a droppable
 * block there names the same one, so a request that slipped in between (cache warming)
 * cannot make this pin a block the server kept. The state goes away when the session
 * ends (`session_shutdown`, except `reload`, which keeps the same session going).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import { withCodexFast } from "./codex-fast.ts";

export const THINKING_PIN_KEY = Symbol.for("xiegent.thinkingPin.v1");

const MAX_DROPPED_PER_SESSION = 5_000;
/** Payloads remembered between two assistant replies. One more and the reply can no longer be matched, so nothing is learned from it. */
const MAX_PENDING_PAYLOADS = 8;
const DISABLED_WARN = "xiegent thinking-pin: thinking/signature 오류로 이 세션에서 블록 제거를 멈췄습니다.";

/** Where the droppable blocks of one sent payload sit: "<message index>.<content index>" -> block identity. */
type SentIndex = Map<string, string>;

interface SessionState {
	dropped: Set<string>;
	/** Payloads sent since the last assistant reply, oldest first. */
	pending: SentIndex[];
	/** More payloads were sent than `pending` holds: the next reply teaches nothing. */
	overflowed: boolean;
	disabled: boolean;
	warned: boolean;
}

interface SharedState {
	sessions: Map<string, SessionState>;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
}

function slot(): Record<symbol, unknown> {
	return globalThis as unknown as Record<symbol, unknown>;
}

function sharedState(): SharedState {
	const g = slot();
	const current = g[THINKING_PIN_KEY];
	if (isRecord(current) && current.sessions instanceof Map) {
		return current as unknown as SharedState;
	}
	const fresh: SharedState = { sessions: new Map() };
	g[THINKING_PIN_KEY] = fresh;
	return fresh;
}

function sessionState(sessionId: string): SessionState {
	const { sessions } = sharedState();
	let state = sessions.get(sessionId);
	if (!state) {
		state = { dropped: new Set(), pending: [], overflowed: false, disabled: false, warned: false };
		sessions.set(sessionId, state);
	}
	// A state made by the earlier shape of this module survives a /reload on globalThis: it held
	// the whole last payload and no pending list. Let the payload go and keep the dropped set.
	if (!Array.isArray(state.pending)) {
		state.pending = [];
		state.overflowed = false;
		Reflect.deleteProperty(state, "lastPayload");
	}
	return state;
}

function sessionKeyOf(ctx: unknown): string {
	try {
		if (!isRecord(ctx)) return "default";
		const sm = ctx.sessionManager;
		if (!isRecord(sm)) return "default";
		const fn = sm.getSessionId;
		if (typeof fn !== "function") return "default";
		const value: unknown = (fn as () => unknown).call(sm);
		return typeof value === "string" && value.length > 0 ? value : "default";
	} catch {
		return "default";
	}
}

/** Identity of a block the server can drop: signature for thinking, data for redacted_thinking. */
function blockIdentity(block: unknown): string | undefined {
	if (!isRecord(block)) return undefined;
	if (block.type === "thinking") {
		return typeof block.signature === "string" && block.signature.length > 0 ? block.signature : undefined;
	}
	if (block.type === "redacted_thinking") {
		return typeof block.data === "string" && block.data.length > 0 ? block.data : undefined;
	}
	return undefined;
}

function addDropped(state: SessionState, identity: string): void {
	if (state.dropped.has(identity)) return;
	while (state.dropped.size >= MAX_DROPPED_PER_SESSION) {
		const oldest = state.dropped.values().next().value;
		if (oldest === undefined) break;
		state.dropped.delete(oldest);
	}
	state.dropped.add(identity);
}

const PATH_PATTERN = /^messages\.(\d+)\.content\.(\d+)$/;

/** The droppable blocks of a payload by position, or undefined when it has none (nothing a diagnostic path could point at). */
function indexSent(payload: unknown): SentIndex | undefined {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
	const index: SentIndex = new Map();
	const messages: unknown[] = payload.messages;
	messages.forEach((message, m) => {
		if (!isRecord(message) || !Array.isArray(message.content)) return;
		const content: unknown[] = message.content;
		content.forEach((block, c) => {
			const identity = blockIdentity(block);
			if (identity !== undefined) index.set(`${m}.${c}`, identity);
		});
	});
	return index.size > 0 ? index : undefined;
}

function sameIndex(a: SentIndex, b: SentIndex): boolean {
	if (a.size !== b.size) return false;
	for (const [position, identity] of a) {
		if (b.get(position) !== identity) return false;
	}
	return true;
}

/** Remembers what was sent until the next assistant reply. A repeat of the newest entry (a cache-warming resend of the same context) adds nothing. */
function rememberSent(state: SessionState, payload: unknown): void {
	const index = indexSent(payload);
	if (index === undefined) return;
	const newest = state.pending[state.pending.length - 1];
	if (newest !== undefined && sameIndex(newest, index)) return;
	if (state.pending.length >= MAX_PENDING_PAYLOADS) {
		state.overflowed = true;
		return;
	}
	state.pending.push(index);
}

/**
 * The block a diagnostic path names. The reply answers one of `sent`, and the server only
 * reports positions that held a droppable block, so a payload without one there cannot be
 * the one answered. When the rest disagree the answer is unknown: undefined, learn nothing.
 */
function identityAt(sent: SentIndex[], position: string): string | undefined {
	let found: string | undefined;
	for (const index of sent) {
		const identity = index.get(position);
		if (identity === undefined) continue;
		if (found !== undefined && found !== identity) return undefined;
		found = identity;
	}
	return found;
}

function learnDropped(state: SessionState, sent: SentIndex[], diagnostics: unknown): void {
	if (!Array.isArray(diagnostics) || sent.length === 0) return;
	for (const diagnostic of diagnostics) {
		if (!isRecord(diagnostic) || diagnostic.type !== "anthropic_input_transformations") continue;
		if (!isRecord(diagnostic.details) || !Array.isArray(diagnostic.details.transformations)) continue;
		for (const transformation of diagnostic.details.transformations) {
			if (!isRecord(transformation) || transformation.type !== "thinking_dropped") continue;
			if (typeof transformation.path !== "string") continue;
			const match = PATH_PATTERN.exec(transformation.path);
			if (!match) continue;
			const identity = identityAt(sent, `${Number(match[1])}.${Number(match[2])}`);
			if (identity !== undefined) addDropped(state, identity);
		}
	}
}

/** Returns a copy of the payload without already-dropped blocks, or undefined when nothing changes. */
function stripDropped(payload: unknown, dropped: Set<string>): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return undefined;
	if (!isRecord(payload.thinking) || !isRecord(payload.thinking.block_binding)) return undefined;
	if (payload.thinking.block_binding.prefix_mismatch_behavior !== "drop_block") return undefined;
	if (dropped.size === 0) return undefined;

	const messages: unknown[] = payload.messages;
	let lastAssistant = -1;
	for (let i = messages.length - 1; i >= 0; i--) {
		const candidate: unknown = messages[i];
		if (isRecord(candidate) && candidate.role === "assistant") {
			lastAssistant = i;
			break;
		}
	}

	let changed = false;
	const nextMessages = messages.map((message, index) => {
		if (index === lastAssistant || !isRecord(message) || message.role !== "assistant") return message;
		if (!Array.isArray(message.content)) return message;
		const content: unknown[] = message.content;
		const kept = content.filter((block) => {
			const identity = blockIdentity(block);
			return identity === undefined || !dropped.has(identity);
		});
		if (kept.length === content.length || kept.length === 0) return message;
		changed = true;
		return { ...message, content: kept };
	});
	return changed ? { ...payload, messages: nextMessages } : undefined;
}

function notifyWarnOnce(state: SessionState, ctx: unknown): void {
	if (state.warned) return;
	try {
		if (!isRecord(ctx) || ctx.hasUI === false || !isRecord(ctx.ui)) return;
		const notify = ctx.ui.notify;
		if (typeof notify !== "function") return;
		state.warned = true;
		(notify as (t: string, l: string) => void).call(ctx.ui, getUiLanguage() === "en" ? "Xiegent stopped removing thinking blocks for this session after a signature error." : DISABLED_WARN, "warning");
	} catch {
		// Warning-only: ignore.
	}
}

export default function xiegentThinkingPin(pi: ExtensionAPI): void {
	// One handler for both payload changes (codex fast tier, then the thinking pin), so the registration order other
	// tests pin stays the same. Each part fails open on its own.
	pi.on("before_provider_request", (event, ctx) => {
		const original = isRecord(event) ? event.payload : undefined;
		let fast: Record<string, unknown> | undefined;
		try {
			fast = withCodexFast(original, isRecord(ctx) ? ctx.model : undefined);
		} catch {
			fast = undefined;
		}
		const payload = fast ?? original;
		try {
			if (isOff("XIEGENT_THINKING_PIN")) return fast;
			const state = sessionState(sessionKeyOf(ctx));
			if (state.disabled) return fast;
			const next = stripDropped(payload, state.dropped);
			// Remember what will actually be sent; a later diagnostic path refers to it.
			rememberSent(state, next ?? payload);
			return next ?? fast;
		} catch {
			return fast;
		}
	});

	pi.on("message_end", (event, ctx) => {
		try {
			if (isOff("XIEGENT_THINKING_PIN")) return;
			const message = isRecord(event) ? event.message : undefined;
			if (!isRecord(message) || message.role !== "assistant") return;
			const state = sessionState(sessionKeyOf(ctx));
			// This reply answers one of the payloads sent since the previous reply; after it they are spent.
			const sent = state.pending;
			const overflowed = state.overflowed;
			state.pending = [];
			state.overflowed = false;
			if (
				message.stopReason === "error" &&
				typeof message.errorMessage === "string" &&
				/thinking|signature/i.test(message.errorMessage)
			) {
				state.disabled = true;
				notifyWarnOnce(state, ctx);
				return;
			}
			if (!overflowed) learnDropped(state, sent, message.diagnostics);
		} catch {
			// Learning must never break the session.
		}
	});

	pi.on("session_shutdown", (event, ctx) => {
		try {
			// A /reload keeps the same session going, so its pins stay. Any other reason ends the
			// session in this process: forget it instead of holding its state until exit.
			if (event.reason === "reload") return;
			sharedState().sessions.delete(sessionKeyOf(ctx));
		} catch {
			// Cleanup only: ignore.
		}
	});
}
