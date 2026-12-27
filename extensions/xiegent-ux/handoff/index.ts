/**
 * xiegent-handoff: lead-only structured compaction + idle handoff.
 *
 * - `session_before_compact`: returns the code-built structured summary
 *   (Requirement 1) instead of a model summary; any failure falls back to
 *   pi's default compaction with one warning. Only a held threshold check is cancelled.
 * - `agent_settled`: when context tokens reach HANDOFF_AT (default 600,000)
 *   and the lead is fully idle, path B runs `ctx.compact()` so the same
 *   structured summary lands in place (OD-1: `newSession` exists only on
 *   ExtensionCommandContext, types.d.ts:311 / runner.js:737).
 * - `turn_end`: compacts a run that passes compaction.thresholdPercent, which
 *   Pi does not read, between its turns with the same summary. When compacting
 *   got the run nothing new (stall.ts), it keeps twice as much each time, lets
 *   the context grow to ROOM_SHARE of the window, and then stops the run.
 *   With XIEGENT_EVICT=on tool outputs leave the context first (../evict), also
 *   where the idle handoff starts; the summary is for what that cannot make room for.
 *   From XIEGENT_EVICT_AT on (150,000) they leave long before any compaction, since every response reads them again.
 * - `session_start`: warns once when the model's pi auto-compaction
 *   threshold is at or below HANDOFF_AT. Settings are read-only.
 * - `input`: stores in the session where a typed or telegram prompt came
 *   from, so the summary tells it from text an extension sent, after a
 *   restart too.
 *
 * Lead only (PI_TASK_DEPTH 0); `XIEGENT_HANDOFF=off` disables everything.
 * Pure logic is in handoff.ts.
 */
import * as path from "node:path";
import { estimateTokens, type ExtensionAPI, findCutPoint, SettingsManager } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { compactionHeld, holdCompaction } from "../../shared/compaction-hold.ts";
import { claimFollowup, settleKey } from "../../shared/followup-claim.ts";
import { readSharedSnapshots } from "../../shared/handoff-state.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import { pendingWakeups } from "../../shared/wake-state.ts";
import { EARLY_FREED_SHARE, earlyCut, earlyEvictionAt, earlyEvictionDue, evictionOn, planEviction, type ProjectedEntry, removedOutputs, TARGET_SHARE } from "../evict/evict.ts";
import {
	handoffMessages,
	buildStructuredSummary,
	computeCompactionThreshold,
	effectiveHandoffAt,
	formatEvicted,
	formatStopped,
	formatThresholdWarn,
	MIN_HANDOFF_AT,
	parseHandoffAt,
	percentCompaction,
	PROMPT_SOURCE_TYPE,
	promptSourceData,
	runLine,
	shouldHandoffAtSettle,
	type BuildInput,
	type BuildResult,
} from "./handoff.ts";
import { stalledRounds } from "./stall.ts";

/** How far a run may fill the window when what it needs does not fit below the line. The rest is for the next outputs and the reply. */
const ROOM_SHARE = 0.9;
/** Bound repeated recovery even when the estimate is low or keepRecentTokens is zero. */
const MAX_STALLED = 8;
const STOPPED_TYPE = "xiegent-handoff:stopped";

export interface HandoffDeps {
	buildSummary?: (input: BuildInput) => BuildResult;
	settingsPath?: string;
	handoffAt?: number;
}

type SettingsContext = { cwd: string; isProjectTrusted(): boolean; model?: Parameters<typeof computeCompactionThreshold>[1] };
type TurnEnd = { outcome: string; toolResults: unknown[]; entries: { type: string }[]; context: { contextEntries: ProjectedEntry[] } };
type RunContext = { sessionManager: object; hasUI?: boolean; ui: { notify(text: string, level: string): void }; abort(): void };
/** pi's appendEntry (docs/extensions.md), which the typecheck stub does not declare. */
type EntryHost = { appendEntry?: (customType: string, data?: unknown) => void };

function isRecord(v: unknown): v is Record<string, unknown> {
	return v !== null && typeof v === "object" && !Array.isArray(v);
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

/**
 * Where Pi's own compaction would cut `entries`, what the model still gets: context edits applied, and of an earlier compaction
 * only what it kept.
 */
function cutOf(entries: ProjectedEntry[], keepRecentTokens: number): { start: number; cut: number } {
	const start = entries.findIndex(({ sourceEntry, messages }) => sourceEntry.type === "compaction" && messages.length > 0) + 1;
	const shown = entries.map(({ sourceEntry, messages: [message] }) => {
		if (message) return { type: "message", message };
		// The entry of a still older compaction is empty, but Pi does not move the cut back over it.
		return sourceEntry.type === "compaction" ? { type: "compaction", summary: "" } : { type: "custom" };
	});
	return { start, cut: findCutPoint(shown, start, shown.length, keepRecentTokens).firstKeptEntryIndex };
}

/** The first entry a compaction at that cut keeps. Undefined while it frees too little: the kept part is sent uncached after each compaction. */
function firstKeptId(entries: ProjectedEntry[], start: number, cut: number, worthFreeing: number): string | undefined {
	// The system message is no part of that: a compaction carries it over.
	const freed = entries.slice(start, cut).flatMap(({ messages }) => messages).filter((message) => message.role !== "system");
	return freed.reduce((sum, message) => sum + estimateTokens(message), 0) > worthFreeing ? entries[cut].sourceEntry.id : undefined;
}

export default function xiegentHandoff(pi: ExtensionAPI, deps: HandoffDeps = {}): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_HANDOFF")) return;

	const handoffAt = deps.handoffAt ?? parseHandoffAt(process.env.XIEGENT_HANDOFF_AT);
	const build = deps.buildSummary ?? buildStructuredSummary;
	let warnedAtStart = false;
	let armed = true;

	/** The settings Pi works with: those of a trusted project over the global ones. None while a file is broken or locked, since Pi goes on with what it read before. */
	const readSettings = (ctx: SettingsContext): unknown => {
		const agentDir = deps.settingsPath === undefined ? undefined : path.dirname(deps.settingsPath);
		const manager = SettingsManager.create(ctx.cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() });
		return manager.drainErrors().length > 0 ? undefined : manager.getSettings();
	};
	const piThresholdOf = (ctx: SettingsContext): number | undefined => computeCompactionThreshold(readSettings(ctx), ctx.model);
	const appliedAt = (ctx: SettingsContext): number => {
		try {
			const settings = readSettings(ctx);
			return effectiveHandoffAt(handoffAt, computeCompactionThreshold(settings, ctx.model), percentCompaction(settings, ctx.model)?.above);
		} catch {
			return handoffAt;
		}
	};

	const collectInput = (branchEntries: unknown, ctx: unknown): BuildInput => {
		const snapshots = readSharedSnapshots();
		return {
			branchEntries,
			cwd: isRecord(ctx) && typeof ctx.cwd === "string" ? ctx.cwd : undefined,
			tasks: snapshots.tasks,
			bg: snapshots.bg,
			...(evictionOn() && Array.isArray(branchEntries) ? { removedOutputs: removedOutputs(branchEntries) } : {}),
		};
	};

	const release = (_event: unknown, ctx: { sessionManager: object }) => holdCompaction(ctx.sessionManager, false);
	pi.on("session_shutdown", release);
	pi.on("agent_end", release);
	pi.on("turn_start", (event, ctx) => {
		// Virtual models check the routed window in prepareRequest, just after turn_start.
		if (ctx.model?.api !== "pi-virtual") release(event, ctx);
	});
	pi.on("message_start", (event, ctx) => {
		if (event.message.role === "assistant" || event.message.role === "user") release(event, ctx);
	});
	pi.on("session_start", (_event, ctx) => {
		holdCompaction(ctx.sessionManager, false);
		try {
			if (warnedAtStart) return;
			warnedAtStart = true;
			const threshold = piThresholdOf(ctx);
			const at = appliedAt(ctx);
			if (threshold !== undefined && at < MIN_HANDOFF_AT) notifyWarn(ctx, formatThresholdWarn(at, threshold, getUiLanguage()));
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
			// A command is expanded or handled before it becomes a message, so its text would never match.
			if (interactiveTui && (text.trim() === "" || text.trim().startsWith("/"))) return;
			(pi as ExtensionAPI & EntryHost).appendEntry?.(PROMPT_SOURCE_TYPE, promptSourceData(text, interactiveTui ? "interactive" : "telegram"));
		} catch {
			// Recording must never break input handling.
		}
	});

	pi.on("session_before_compact", (event, ctx) => {
		const held = compactionHeld(ctx.sessionManager, isRecord(event) ? event.reason : undefined);
		holdCompaction(ctx.sessionManager, false);
		if (held) return { cancel: true };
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

	/** Takes old tool outputs out of the context. Undefined when that is off, or would leave more than `most`. */
	const evict = (event: TurnEnd, ctx: RunContext, cut: number, tokens: number, most: number) => {
		const plan = evictionOn() ? planEviction(event.context.contextEntries, cut, tokens, most) : undefined;
		if (!plan) return undefined;
		ctx.ui.notify(formatEvicted(plan.outputs, tokens, plan.after, getUiLanguage()), "info");
		return { entries: [...event.entries, ...plan.entries] };
	};

	/** Ends the run and leaves the reason in the session: the user finds it later, and the model reads it with the next prompt. */
	const stop = (event: TurnEnd, ctx: RunContext, rounds: number, tokens: number, contextWindow: number) => {
		const content = formatStopped(rounds, tokens, contextWindow, getUiLanguage());
		if (!ctx.hasUI) console.error(content);
		holdCompaction(ctx.sessionManager, false); // the next prompt needs room again
		ctx.abort();
		return { entries: [...event.entries, { type: "custom_message", customType: STOPPED_TYPE, content, display: true }] };
	};

	// Between the turns of a run, where Pi checks its own line too; ctx.compact() would abort the run.
	let leftToPi = false;
	pi.on("session_compact", (_event, ctx) => {
		holdCompaction(ctx.sessionManager, false);
		leftToPi = false;
	});
	pi.on("turn_end", (event: TurnEnd, ctx) => {
		holdCompaction(ctx.sessionManager, false);
		// Without tool results the run is about to settle, which agent_settled handles.
		const settling = event.toolResults.length === 0;
		if (ctx.signal?.aborted || event.outcome !== "completed" || (settling && !evictionOn())) return undefined;
		// `pi -p` prints the reply only while it is the last message.
		if (settling && !ctx.hasUI) return undefined;
		if (event.entries.some((entry) => entry.type === "compaction")) return undefined;
		// Pi's own count (what the last response reported and the results behind it) and the window it counts against: a routed model has none of its own.
		const usage = ctx.getContextUsage();
		if (!usage) return undefined;
		const entries = event.context.contextEntries;
		// After a compaction Pi has no count while the provider reports no usage, but holds its own line by this estimate.
		const tokens = usage.tokens ?? entries.flatMap(({ messages }) => messages).reduce((sum, message) => sum + estimateTokens(message), 0);
		const line = runLine(readSettings(ctx), { ...ctx.model, contextWindow: usage.contextWindow });
		if (!line) return undefined;
		const above = settling ? Math.min(line.above, appliedAt(ctx) - 1) : line.above;
		const skip = leftToPi || tokens <= above;
		try {
			const branch = ctx.sessionManager.getBranch();
			// Recovery can repeat below either line. Even a valid cut need not make progress.
			const stalled = stalledRounds(branch, skip ? MAX_STALLED + 1 : 1);
			if (!settling && stalled > MAX_STALLED) return stop(event, ctx, stalled, tokens, usage.contextWindow);
			if (skip) {
				const early = earlyEvictionAt();
				if (leftToPi || early === undefined || tokens <= early || !earlyEvictionDue(branch)) return undefined;
				return evict(event, ctx, earlyCut(entries), tokens, tokens - early * EARLY_FREED_SHARE);
			}
			const { start, cut } = cutOf(entries, line.keepRecentTokens * 2 ** stalled);
			const evicted = evict(event, ctx, cut, tokens, above * TARGET_SHARE);
			if (evicted || settling) return evicted;
			if (stalled === 0 && (line.byPi || usage.tokens === null)) return undefined;
			// From the second time on Pi's own compaction would undo what is kept here.
			holdCompaction(ctx.sessionManager, stalled > 0);
			const keptId = firstKeptId(entries, start, cut, line.keepRecentTokens / 2);
			// Too little to free, or the cut is at a message another handler only proposed so far: that has no lasting id yet.
			if (!branch.some((entry: { id: string }) => entry.id === keptId)) {
				const full = tokens > usage.contextWindow * ROOM_SHARE;
				return stalled > 0 && full ? stop(event, ctx, stalled, tokens, usage.contextWindow) : undefined;
			}
			const result = build(collectInput(branch, ctx));
			if (!result.overflow && result.summary !== undefined) {
				return { entries: [...event.entries, { type: "compaction", summary: result.summary, firstKeptEntryId: keptId, details: result.details }] };
			}
			notifyWarn(ctx, handoffMessages[getUiLanguage()].overflow);
		} catch {
			notifyWarn(ctx, handoffMessages[getUiLanguage()].compact);
		}
		holdCompaction(ctx.sessionManager, false);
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
		holdCompaction(ctx.sessionManager, false);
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
