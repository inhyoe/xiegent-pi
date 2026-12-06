/**
 * Xiegent continue: at agent_settled, if the lead ended the turn quietly with
 * open todos (and nothing will wake it), send one follow-up naming them; if
 * all todos finished this turn, send one audit follow-up. Lead only;
 * XIEGENT_CONTINUE=off disables. Pure logic is in continue.ts.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { claimFollowup, settleKey } from "../../shared/followup-claim.ts";
import { isOrcaWorker } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { pendingWakeups } from "../../shared/wake-state.ts";
import { branchMessages } from "../replycheck/replycheck.ts";
import {
	AUDIT_MESSAGE,
	WORKLOG_MESSAGE,
	decideContinuation,
	findUserAnchor,
	rememberWorklogKey,
	sessionFilePath,
	worklogAnchorKey,
	worklogLedger,
} from "./continue.ts";

/**
 * A due auto reload goes first (user decision 2026-12-05: continue yields): messages sent from agent_settled run in the
 * order they were sent, so `/xiegent-reload` queued here runs before this follow-up, which then runs on the new code.
 * Without this, the follow-up started a run first and the reload never happened (auto-reload loads after this group).
 */
function reloadFirst(ctx: unknown): void {
	try {
		const slot = (globalThis as unknown as Record<symbol, unknown>)[Symbol.for("xiegent.auto-reload.v1")];
		if (slot === null || typeof slot !== "object") return;
		const send = (slot as { sendIfDue?: unknown }).sendIfDue;
		if (typeof send === "function") send(ctx);
	} catch {
		// A reload problem never blocks the follow-up.
	}
}

export default function xiegentContinue(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	if (isOff("XIEGENT_CONTINUE")) return;
	const worklogEnabled = !isOff("XIEGENT_WORKLOG");
	pi.on("agent_settled", (event, ctx) => {
		try {
			if (event.aborted || isOrcaWorker()) return;
			const messages = branchMessages(ctx.sessionManager.getBranch());
			let worklog = false;
			if (worklogEnabled) {
				const anchor = findUserAnchor(messages);
				worklog = anchor ? !worklogLedger().written.has(worklogAnchorKey(sessionFilePath(ctx), messages, anchor)) : true;
			}
			const decision = decideContinuation({ messages, wakeups: pendingWakeups(), worklog });
			if (decision.kind === "none") return;
			const key = settleKey(ctx);
			if (!claimFollowup(key, "continue")) return;
			reloadFirst(ctx);
			pi.sendUserMessage(decision.text);
			if (key !== undefined && decision.text === AUDIT_MESSAGE + WORKLOG_MESSAGE) {
				rememberWorklogKey(worklogLedger().instructed, key);
			}
		} catch {
			// Notification-only: ignore.
		}
	});
}
