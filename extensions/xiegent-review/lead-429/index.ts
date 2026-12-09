import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { claimFollowup, settleKey } from "../../shared/followup-claim.ts";
import { isOrcaWorker } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getAutoReloadState } from "../../xiegent-ux/auto-reload/index.ts";
import { branchMessages } from "../replycheck/replycheck.ts";
import { anchorBlocksResume, decideResume, lead429State, noticeLine, RESUME_MESSAGE, stopFromBranch } from "./lead-429.ts";

interface Lead429Deps {
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
	env?: NodeJS.ProcessEnv;
}

/** Context fields read at expiry (the host stub types handler contexts loosely, types/pi-stubs.d.ts). */
interface ResumeContext {
	model?: { provider?: string; id?: string };
	isIdle(): boolean;
	hasPendingMessages(): boolean;
	ui: { getEditorText?: () => string | undefined };
}

export function createLead429(deps: Lead429Deps = {}): (pi: ExtensionAPI) => void {
	return pi => {
		const env = deps.env ?? process.env;
		if (taskDepth(env) >= 1 || isOff("XIEGENT_LEAD_429", env)) return;
		const now = deps.now ?? Date.now;
		const setTimer = deps.setTimer ?? setTimeout;
		const clearTimer = deps.clearTimer ?? (h => clearTimeout(h as ReturnType<typeof setTimeout>));
		const state = lead429State();

		function cancel(keepPending: boolean) {
			state.gen++;
			if (state.timer !== null) clearTimer(state.timer);
			state.timer = null;
			if (!keepPending) state.pending = null;
		}
		if (state.timer !== null) cancel(true);

		function arm(ctx: ResumeContext, delay: number) {
			const gen = state.gen;
			const handle = setTimer(() => {
				if (state.gen !== gen) return; // A cleared callback cannot consume a newer runtime's wait.
				const pending = state.pending;
				state.timer = null;
				state.pending = null;
				try {
					if (!pending || settleKey(ctx) !== pending.leafId || ctx.isIdle() !== true || ctx.hasPendingMessages() !== false
						|| ctx.model?.provider !== pending.provider || ctx.model.id !== pending.modelId || ctx.ui.getEditorText?.()?.trim()) return;
					pi.sendMessage({ customType: "xiegent-lead429", content: RESUME_MESSAGE, display: true }, { triggerTurn: true });
				} catch { /* An unavailable context or runtime must not resume the lead. */ }
			}, delay);
			state.timer = handle;
			(handle as { unref?: () => void } | null)?.unref?.();
		}

		pi.on("session_start", (event, ctx) => {
			const pending = state.pending;
			if (event?.reason === "reload" && pending && settleKey(ctx) === pending.leafId) {
				arm(ctx, Math.max(0, pending.fireAt - now()));
			} else cancel(false);
		});
		pi.on("agent_start", () => cancel(false));
		pi.on("agent_settled", (event, ctx) => {
			try {
				const branch = event.aborted ? undefined : ctx.sessionManager.getBranch();
				const stop = stopFromBranch(branch);
				if (!stop) {
					state.streak = 0;
					state.streakProvider = null;
					return;
				}
				if (isOrcaWorker(env)) return;
				if (ctx.model?.provider !== stop.provider || ctx.model.id !== stop.modelId || anchorBlocksResume(branchMessages(branch))) return;
				const key = settleKey(ctx);
				if (!key || !claimFollowup(key, "lead429")) return;
				const streak = state.streakProvider === stop.provider ? state.streak : 0;
				const d = decideResume({ now: now(), stop, streak, total: state.total });
				if (d.kind === "stop") {
					ctx.ui.notify(noticeLine(d, stop), "warning");
					return;
				}
				state.streak = streak + 1;
				state.streakProvider = stop.provider;
				state.total++;
				cancel(false);
				state.pending = { leafId: key, provider: stop.provider, modelId: stop.modelId, fireAt: d.resumeAt };
				// A later settle handler can outlast the margin. Let the new runtime arm after a queued reload.
				const reload = getAutoReloadState();
				if (!reload.registered || !(reload.externalSent || reload.sendIfDue?.(ctx))) arm(ctx, d.delayMs);
				ctx.ui.notify(noticeLine(d, stop), "info");
			} catch { /* A failed settle check must not interrupt other extensions. */ }
		});
		pi.on("session_tree", () => cancel(false));
		pi.on("session_shutdown", event => cancel(event?.reason === "reload"));
		pi.on("input", event => {
			// Registered commands are dispatched before input; extension messages are not user intervention.
			if (state.pending && event.source !== "extension") cancel(false);
		});
		pi.on("model_select", () => { if (state.pending) cancel(false); });
	};
}

export default createLead429();
