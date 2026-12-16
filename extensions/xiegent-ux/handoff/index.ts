/**
 * xiegent-handoff: lead-only structured compaction + idle handoff.
 *
 * - `session_before_compact`: returns the code-built structured summary
 *   (Requirement 1) instead of a model summary; any failure falls back to
 *   pi's default compaction with one warning, never `{ cancel: true }`.
 * - `agent_settled`: when context tokens reach HANDOFF_AT (default 600,000)
 *   and the lead is fully idle, path B runs `ctx.compact()` so the same
 *   structured summary lands in place (OD-1: `newSession` exists only on
 *   ExtensionCommandContext, types.d.ts:311 / runner.js:737).
 * - `session_start`: warns once when the model's pi auto-compaction
 *   threshold is at or below HANDOFF_AT. Settings are read-only.
 *
 * Lead only (PI_TASK_DEPTH 0); `XIEGENT_HANDOFF=off` disables everything.
 * Pure logic is in handoff.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { claimFollowup, settleKey } from "../../shared/followup-claim.ts";
import { readSharedSnapshots, readUserPrompts, recordUserInput } from "../../shared/handoff-state.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import { pendingWakeups } from "../../shared/wake-state.ts";
import {
	handoffMessages,
	buildStructuredSummary,
	computeCompactionThreshold,
	effectiveHandoffAt,
	formatThresholdWarn,
	MIN_HANDOFF_AT,
	parseHandoffAt,
	shouldHandoffAtSettle,
	type BuildInput,
	type BuildResult,
} from "./handoff.ts";

export interface HandoffDeps {
	buildSummary?: (input: BuildInput) => BuildResult;
	settingsPath?: string;
	handoffAt?: number;
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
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

function branchOf(ctx: unknown): unknown {
	try {
		if (!isRecord(ctx)) return [];
		const sm = ctx.sessionManager;
		if (!isRecord(sm) || typeof sm.getBranch !== "function") return [];
		return (sm.getBranch as () => unknown).call(sm);
	} catch {
		return [];
	}
}

function notifyWarn(ctx: unknown, text: string): void {
	try {
		if (!isRecord(ctx) || !isRecord(ctx.ui)) return;
		const notify = ctx.ui.notify;
		if (typeof notify === "function") (notify as (t: string, l: string) => void).call(ctx.ui, text, "warning");
	} catch {
		// Warning-only: ignore.
	}
}

function defaultSettingsPath(): string {
	const agentDir = process.env.PI_CODING_AGENT_DIR;
	return agentDir
		? path.join(agentDir, "settings.json")
		: path.join(os.homedir(), ".pi", "agent", "settings.json");
}

export default function xiegentHandoff(pi: ExtensionAPI, deps: HandoffDeps = {}): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_HANDOFF")) return;

	const handoffAt = deps.handoffAt ?? parseHandoffAt(process.env.XIEGENT_HANDOFF_AT);
	const build = deps.buildSummary ?? buildStructuredSummary;
	let warnedAtStart = false;
	let armed = true;

	const piThresholdOf = (ctx: unknown): number | undefined => {
		let settings: unknown;
		try {
			settings = JSON.parse(fs.readFileSync(deps.settingsPath ?? defaultSettingsPath(), "utf8")) as unknown;
		} catch {
			settings = undefined;
		}
		const model = isRecord(ctx) && isRecord(ctx.model) ? ctx.model : undefined;
		return computeCompactionThreshold(settings, model);
	};
	const appliedAt = (ctx: unknown): number => {
		try {
			return effectiveHandoffAt(handoffAt, piThresholdOf(ctx));
		} catch {
			return handoffAt;
		}
	};

	const collectInput = (branchEntries: unknown, ctx: unknown): BuildInput => {
		const snapshots = readSharedSnapshots();
		return {
			branchEntries,
			cwd: isRecord(ctx) && typeof ctx.cwd === "string" ? ctx.cwd : undefined,
			prompts: readUserPrompts(sessionKeyOf(ctx)),
			tasks: snapshots.tasks,
			bg: snapshots.bg,
		};
	};

	pi.on("session_start", (_event, ctx) => {
		try {
			if (warnedAtStart) return;
			warnedAtStart = true;
			const threshold = piThresholdOf(ctx);
			if (threshold !== undefined && effectiveHandoffAt(handoffAt, threshold) < MIN_HANDOFF_AT) {
				notifyWarn(ctx, formatThresholdWarn(effectiveHandoffAt(handoffAt, threshold), threshold, getUiLanguage()));
			}
		} catch {
			// Warning-only: ignore.
		}
	});

	pi.on("input", (event, ctx) => {
		try {
			const mode = isRecord(ctx) ? ctx.mode : undefined;
			const source = isRecord(event) ? event.source : undefined;
			const text = isRecord(event) ? event.text : undefined;
			if (typeof text !== "string") return;
			const interactiveTui = mode === "tui" && source === "interactive";
			const telegram = source === "extension" && text.startsWith("[telegram] ");
			if (!interactiveTui && !telegram) return;
			recordUserInput(sessionKeyOf(ctx), text, source);
		} catch {
			// Recording must never break input handling.
		}
	});

	pi.on("session_before_compact", (event, ctx) => {
		try {
			if (isRecord(event) && isRecord(event.signal) && event.signal.aborted === true) return undefined;
			const preparation = isRecord(event) ? event.preparation : undefined;
			if (
				!isRecord(preparation) ||
				typeof preparation.firstKeptEntryId !== "string" ||
				typeof preparation.tokensBefore !== "number" ||
				!Number.isFinite(preparation.tokensBefore)
			) {
				notifyWarn(ctx, handoffMessages[getUiLanguage()].compact);
				return undefined;
			}
			const result = build(collectInput(isRecord(event) ? event.branchEntries : undefined, ctx));
			if (result.overflow || result.summary === undefined) {
				notifyWarn(ctx, handoffMessages[getUiLanguage()].overflow);
				return undefined;
			}
			return {
				compaction: {
					summary: result.summary,
					firstKeptEntryId: preparation.firstKeptEntryId,
					tokensBefore: preparation.tokensBefore,
					details: result.details,
				},
			};
		} catch {
			notifyWarn(ctx, handoffMessages[getUiLanguage()].compact);
			return undefined;
		}
	});

	pi.on("session_compact_failed", (event, ctx) => {
		try {
			if (isRecord(event) && event.fromExtension === true && event.aborted !== true) {
				notifyWarn(ctx, handoffMessages[getUiLanguage()].compact);
			}
		} catch {
			// Warning-only: ignore.
		}
	});

	pi.on("agent_settled", (event, ctx) => {
		try {
			const settleAt = appliedAt(ctx);
			if (settleAt < MIN_HANDOFF_AT) return; // 경고 문구와 같이: 조정값이 최소 미만이면 handoff 안 함
			let tokens: unknown;
			try {
				const usage = isRecord(ctx) && typeof ctx.getContextUsage === "function"
					? (ctx.getContextUsage as () => unknown).call(ctx)
					: undefined;
				tokens = isRecord(usage) ? usage.tokens : undefined;
			} catch {
				tokens = undefined;
			}
			// §11.5-1 armed flag: re-arm only after tokens were seen below the line.
			if (typeof tokens === "number" && Number.isFinite(tokens) && tokens < settleAt) {
				armed = true;
				return;
			}
			let hasPending: unknown;
			try {
				hasPending = isRecord(ctx) && typeof ctx.hasPendingMessages === "function"
					? (ctx.hasPendingMessages as () => unknown).call(ctx)
					: undefined;
			} catch {
				hasPending = undefined;
			}
			const branchEntries = branchOf(ctx);
			const snapshots = readSharedSnapshots();
			const go = shouldHandoffAtSettle({
				aborted: isRecord(event) ? event.aborted : undefined,
				hasPendingMessages: hasPending,
				tokens,
				handoffAt: settleAt,
				armed,
				wakeups: pendingWakeups(),
				tasks: snapshots.tasks,
				bg: snapshots.bg,
				branchEntries,
			});
			if (!go) return;
			// §11.7-1/§11.8: an incomplete or overflowing state must not
			// auto-continue into a replacement compaction; warn once instead.
			const built = build(collectInput(branchEntries, ctx));
			if (built.overflow) {
				armed = false;
				notifyWarn(ctx, handoffMessages[getUiLanguage()].overflow);
				return;
			}
			if (built.incomplete) {
				armed = false;
				notifyWarn(ctx, handoffMessages[getUiLanguage()].incomplete);
				return;
			}
			if (!claimFollowup(settleKey(ctx), "handoff")) return;
			armed = false;
			if (isRecord(ctx) && typeof ctx.compact === "function") {
				(ctx.compact as () => void).call(ctx);
			}
		} catch {
			// The settle path must never break the session.
		}
	});
}
