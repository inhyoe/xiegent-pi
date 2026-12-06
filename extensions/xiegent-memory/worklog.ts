/**
 * R3 fallback worklog writer: when the lead's turn ends with every todo
 * finished and no audit+worklog instruction actually went out on this
 * settle (or the agent never wrote after one), the extension appends one
 * minimal entry itself via appendWorklog. Fire-and-forget: no new turn, no
 * success notice; a failure warns once per session (R6.2).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../shared/flags.ts";
import { isOrcaWorker } from "../shared/orca-worker.ts";
import { settleKey } from "../shared/followup-claim.ts";
import { redactText } from "../shared/redact.ts";
import { taskDepth } from "../shared/task-env.ts";
import { pendingWakeups } from "../shared/wake-state.ts";
import {
	completedSince,
	findUserAnchor,
	hasWorklogWriteAfter,
	rememberWorklogKey,
	sessionFilePath,
	worklogAnchorKey,
	worklogDue,
	worklogLedger,
	type UserAnchor,
} from "../xiegent-review/continue/continue.ts";
import { branchMessages, messageText } from "../xiegent-review/replycheck/replycheck.ts";
import { appendWorklog, projectIdentityAsync, scheduleMemoryWrite } from "./store.ts";

const REQUEST_CP_MAX = 200;
const DONE_SHOWN_MAX = 5;
const PR_SHOWN_MAX = 10;
const PR_URL_RE = /https:\/\/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/g;

function textField(raw: string): string {
	return redactText(raw).replace(/\s+/g, " ").trim();
}

function requestField(anchorText: string): string {
	// Mask the whole anchor before picking the first line or cutting, so a
	// secret straddling the cut cannot leak a prefix.
	const masked = redactText(anchorText);
	const first = masked.split(/\r?\n/).find((l) => l.trim().length > 0)?.trim() ?? "";
	if (first === "") return "(요청 없음)";
	const cps = Array.from(first);
	return cps.length > REQUEST_CP_MAX ? cps.slice(0, REQUEST_CP_MAX).join("") + "…" : first;
}

function doneField(messages: unknown[], anchor: UserAnchor): string {
	const titles = completedSince(messages, anchor.index).map((t) => textField(t) || "(제목 없음)");
	if (titles.length === 0) return "-";
	const shown = titles.slice(0, DONE_SHOWN_MAX).join(" · ");
	return titles.length > DONE_SHOWN_MAX ? `${shown} 외 ${titles.length - DONE_SHOWN_MAX}개` : shown;
}

function prField(messages: unknown[], anchor: UserAnchor, remote: string | null): string {
	if (!remote) return "-";
	const want = remote.toLowerCase();
	const seen = new Set<string>();
	const out: string[] = [];
	for (let i = anchor.index + 1; i < messages.length && out.length < PR_SHOWN_MAX; i++) {
		const m = messages[i];
		if (m === null || typeof m !== "object" || Array.isArray(m)) continue;
		const role = (m as { role?: unknown }).role;
		if (role !== "assistant" && role !== "toolResult") continue;
		const text = messageText(m);
		if (text === undefined) continue;
		for (const match of text.matchAll(PR_URL_RE)) {
			if (`github.com/${match[1]}/${match[2]}`.toLowerCase() !== want) continue;
			if (seen.has(match[3])) continue;
			seen.add(match[3]);
			out.push(`#${match[3]}`);
			if (out.length >= PR_SHOWN_MAX) break;
		}
	}
	return out.length > 0 ? out.join(" · ") : "-";
}

function fallbackText(messages: unknown[], anchor: UserAnchor, remote: string | null): string {
	return [
		`- 요청: ${requestField(anchor.text)}`,
		`- 한 일: ${doneField(messages, anchor)}`,
		`- 결과: ${prField(messages, anchor, remote)}`,
		"- 남은 일: -",
		"(자동 기록)",
	].join("\n");
}

export function registerWorklogHook(
	pi: ExtensionAPI,
	opts: { home: string; env?: Record<string, string | undefined> },
): void {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1) return; // R3.4
	if (isOff("XIEGENT_WORKLOG", env)) return; // R3.4/R6.1: not even registered
	let warned = false;
	const warnOnce = (ctx: unknown, e: unknown): void => {
		if (warned) return;
		warned = true;
		try {
			const c = ctx as { hasUI?: unknown; ui?: { notify?: unknown } } | null;
			if (!c || c.hasUI === false || typeof c.ui?.notify !== "function") return;
			const first = (e instanceof Error ? e.message : String(e)).split(/\r?\n/)[0] ?? "";
			(c.ui.notify as (text: string, type: string) => void).call(
				c.ui,
				`xiegent: 작업 기록을 남기지 못했습니다 — ${Array.from(first).slice(0, 120).join("")}`,
				"warning",
			);
		} catch {
			// No UI: stay quiet (R6.2).
		}
	};
	pi.on("agent_settled", (event, ctx) => {
		try {
			if (event.aborted || isOrcaWorker(env)) return;
			// Read the settle key, branch and session file synchronously at
			// handler entry (R3.1): a continue sendUserMessage may move the
			// leaf afterwards, and the deferred check must not follow it.
			const key = settleKey(ctx);
			const messages = branchMessages(ctx.sessionManager.getBranch());
			const sessionFile = sessionFilePath(ctx);
			const cwd = ctx.cwd;
			scheduleMemoryWrite(async () => {
				try {
					if (pendingWakeups() !== 0) return; // (b)
					if (!worklogDue(messages)) return; // (a)
					const anchor = findUserAnchor(messages);
					if (!anchor) return;
					const ledger = worklogLedger();
					// (c) verdict on what actually went out on this settle;
					// an undefined key means continue could not send either.
					if (key !== undefined && ledger.instructed.has(key)) return;
					if (hasWorklogWriteAfter(messages, anchor.index)) return; // (d)
					const akey = worklogAnchorKey(sessionFile, messages, anchor);
					if (ledger.written.has(akey)) return; // (e)
					rememberWorklogKey(ledger.written, akey); // kept on failure too
					const { remote } = await projectIdentityAsync(cwd);
					await appendWorklog(opts.home, cwd, fallbackText(messages, anchor, remote));
				} catch (e) {
					warnOnce(ctx, e);
				}
			});
		} catch {
			// The fallback writer never throws out of the handler (R3.3).
		}
	});
}
