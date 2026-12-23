/**
 * Generic opt-in IPC control channel contract for managed pi children.
 *
 * A child is managed only when its model is a non-agy pi model and the optional global account hook
 * `managesRetry(model)` returns `true`. Unmanaged children never open an IPC channel and keep their
 * existing behavior.
 *
 * Wire contract (Node IPC only; stdout markers are never accepted):
 * - Parent -> Child (per prompt): `{ version: 1, type: "prepare", runId }`
 * - Child -> Parent (readiness):  `{ version: 1, type: "ready", runId }`
 * - Child -> Parent (terminal):   `{ version: 1, runId, retryable: false, reason }`
 */
import { randomUUID } from "node:crypto";
import { managesRetry } from "./account-hooks.ts";

export const MANAGED_CHILD_PROTOCOL_VERSION = 1 as const;

export const DEFAULT_MANAGED_READY_TIMEOUT_MS = 15_000;

export const MANAGED_TERMINAL_REASONS = [
	"exhausted",
	"scope_unknown",
	"unsafe_resume",
	"identity_unknown",
] as const;

export type ManagedTerminalReason = (typeof MANAGED_TERMINAL_REASONS)[number];

export type ManagedChildFailureReason =
	| ManagedTerminalReason
	| "ready_timeout"
	| "channel_unavailable"
	| "lost_terminal";

const TERMINAL_REASON_SET: ReadonlySet<string> = new Set(MANAGED_TERMINAL_REASONS);

export interface ManagedPrepareMessage {
	version: 1;
	type: "prepare";
	runId: string;
}

export interface ManagedReadyMessage {
	version: 1;
	type: "ready";
	runId: string;
}

export interface ManagedTerminalMessage {
	version: 1;
	runId: string;
	retryable: false;
	reason: ManagedTerminalReason;
}

export interface ManagedTerminalState {
	version: 1;
	runId: string;
	retryable: false;
	reason: ManagedChildFailureReason;
	/** True only when the child sent a valid IPC terminal message matching this runId. */
	confirmed: boolean;
	/** Parent-only evidence: the ready gate never opened for this prompt. */
	promptNotSent: boolean;
}

export function isManagedTerminalReason(value: unknown): value is ManagedTerminalReason {
	return typeof value === "string" && TERMINAL_REASON_SET.has(value);
}

/** True only for non-agy pi models explicitly opted in via `account-hooks.ts` `managesRetry(model)`. */
export function isManagedChildModel(model: string | undefined): boolean {
	if (!model || model.startsWith("agy/")) return false;
	return managesRetry(model);
}

export function issueManagedRunId(): string {
	return randomUUID();
}

export function createPrepareMessage(runId: string): ManagedPrepareMessage {
	return { version: MANAGED_CHILD_PROTOCOL_VERSION, type: "prepare", runId };
}

/** Parses one structured Node IPC message from a managed child; returns undefined for any invalid shape. */
export function parseManagedIpcMessage(raw: unknown): ManagedReadyMessage | ManagedTerminalMessage | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const msg = raw as Record<string, unknown>;
	if (msg.version !== MANAGED_CHILD_PROTOCOL_VERSION) return undefined;
	if (typeof msg.runId !== "string" || msg.runId.length === 0) return undefined;
	if (msg.type === "ready" && Object.keys(msg).length === 3) {
		return { version: MANAGED_CHILD_PROTOCOL_VERSION, type: "ready", runId: msg.runId };
	}
	if (Object.keys(msg).length === 4 && msg.type === undefined && msg.retryable === false && isManagedTerminalReason(msg.reason)) {
		return {
			version: MANAGED_CHILD_PROTOCOL_VERSION,
			runId: msg.runId,
			retryable: false,
			reason: msg.reason,
		};
	}
	return undefined;
}
