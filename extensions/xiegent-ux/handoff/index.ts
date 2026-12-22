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
 * - `turn_end`: compacts a run that passes compaction.thresholdPercent, which
 *   Pi does not read, between its turns with the same summary.
 * - `session_start`: warns once when the model's pi auto-compaction
 *   threshold is at or below HANDOFF_AT. Settings are read-only.
 *
 * Lead only (PI_TASK_DEPTH 0); `XIEGENT_HANDOFF=off` disables everything.
 * Pure logic is in handoff.ts.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { buildSessionProjection, estimateTokens, type ExtensionAPI, findCutPoint } from "@earendil-works/pi-coding-agent";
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
	percentCompaction,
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

/** Where Pi's own compaction would cut `branch`; undefined while that frees too little: the kept part is sent uncached after each one. */
function firstKeptId(branch: unknown[], keepRecentTokens: number): string | undefined {
	// Like Pi, cut what the model still gets: context edits applied, and of an earlier compaction only what it kept.
	const { entries } = buildSessionProjection(branch);
	const start = entries.findIndex(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0) + 1;
	const shown = entries.map(({ sourceEntry, messages: [message] }) => {
		if (message) return { type: "message", message };
		// The entry of a still older compaction is empty, but Pi does not move the cut back over it.
		return sourceEntry.type === "compaction" ? { type: "compaction", summary: "" } : { type: "custom" };
	});
	const cut = findCutPoint(shown, start, shown.length, keepRecentTokens).firstKeptEntryIndex;
	// The system message is no part of that: a compaction carries it over.
	const freed = entries.slice(start, cut).flatMap(({ messages }) => messages).filter((message) => message.role !== "system");
	return freed.reduce((sum, message) => sum + estimateTokens(message), 0) > keepRecentTokens / 2 ? entries[cut].sourceEntry.id : undefined;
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

	const readSettings = (): unknown => {
		try {
			return JSON.parse(fs.readFileSync(deps.settingsPath ?? defaultSettingsPath(), "utf8")) as unknown;
		} catch {
			return undefined;
		}
	};
	const piThresholdOf = (ctx: unknown): number | undefined => {
		const model = isRecord(ctx) && isRecord(ctx.model) ? ctx.model : undefined;
		return computeCompactionThreshold(readSettings(), model);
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

	// Between the turns of a run, where Pi checks its own line too; ctx.compact() would abort the run.
	let leftToPi = false;
	pi.on("session_compact", () => {
		leftToPi = false;
	});
	pi.on("turn_end", (event, ctx) => {
		// Without tool results the run is about to settle, which agent_settled handles.
		if (leftToPi || event.outcome !== "completed" || event.toolResults.length === 0) return undefined;
		if (event.entries.some((entry: { type: string }) => entry.type === "compaction")) return undefined;
		const line = percentCompaction(readSettings(), ctx.model);
		// Pi's own count: what the last response reported and the results behind it.
		const tokens = line && ctx.getContextUsage()?.tokens;
		if (!line || !tokens || tokens <= line.above) return undefined;
		try {
			const branch = ctx.sessionManager.getBranch();
			const keptId = firstKeptId(branch, line.keepRecentTokens);
			if (keptId === undefined) return undefined;
			const result = build(collectInput(branch, ctx));
			if (!result.overflow && result.summary !== undefined) {
				return { entries: [...event.entries, { type: "compaction", summary: result.summary, firstKeptEntryId: keptId, details: result.details }] };
			}
			notifyWarn(ctx, handoffMessages[getUiLanguage()].overflow);
		} catch {
			notifyWarn(ctx, handoffMessages[getUiLanguage()].compact);
		}
		leftToPi = true;
		return undefined;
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
