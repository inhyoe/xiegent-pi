/**
 * 자식-리드 통신 (child comm): tools a child task worker uses to talk to the lead.
 * Registered only when the child's environment carries a mailbox dir (PI_TASK_MAILBOX,
 * see extensions/shared/task-env.ts): `ask_lead` posts a question and blocks for the
 * lead's answer, `report_lead` posts a non-blocking progress note.
 *
 * No runtime imports besides node: and relative modules, so tests can import this file
 * directly (there is no node_modules in this repo): the caller passes the TypeBox `Type`
 * builder as `deps.Type` (index.ts passes its own imported `Type`); when absent, plain
 * JSON-schema objects are built instead (the same shapes typebox produces).
 */
import fs from "node:fs";
import path from "node:path";
import { readTaskEnv } from "../shared/task-env.ts";
import {
	expireQuestion as defaultExpireQuestion,
	postQuestion as defaultPostQuestion,
	postReport as defaultPostReport,
	waitForAnswer as defaultWaitForAnswer,
	type WaitForAnswerOptions,
} from "../shared/task-mailbox.ts";
import type * as TypeBoxModule from "typebox";

/** Injectable mailbox functions, schema builder, and clock for tests (defaults hit the real on-disk mailbox). */
export interface ChildCommDeps {
	/** TypeBox `Type` builder (required in production: index.ts passes its imported `Type`).
	 * When absent, plain JSON-schema objects are built instead. */
	Type?: typeof TypeBoxModule.Type;
	postQuestion?: (dir: string, question: string) => string;
	waitForAnswer?: (dir: string, id: string, opts: WaitForAnswerOptions) => Promise<string | undefined>;
	postReport?: (dir: string, text: string) => string;
	expireQuestion?: (dir: string, id: string, reason: "timeout" | "aborted") => boolean;
	pollMs?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_TIMEOUT_MINUTES = 10;
const MIN_TIMEOUT_MINUTES = 1;
const MAX_TIMEOUT_MINUTES = 30;

// Silence cannot decide a contract, grant permission, or authorize changes outside the brief.
const NO_APPROVAL = "No approval was given. Continue only with reversible work already authorized. If the missing decision prevents progress, report what is blocked and which decision you need.";
/** Returned when the tool's abort signal fires before an answer arrives. */
export const ASK_LEAD_CANCELLED = `Question cancelled. ${NO_APPROVAL}`;

/** Plain JSON-schema shapes (the same shapes typebox produces); used when deps.Type is absent. */
const FallbackType = {
	String: (opts: Record<string, unknown> = {}) => ({ type: "string", ...opts }),
	Number: (opts: Record<string, unknown> = {}) => ({ type: "number", ...opts }),
	Optional: (s: Record<string, unknown>) => ({ ...s, __optional: true }),
	Object: (props: Record<string, Record<string, unknown>>) => ({
		type: "object",
		properties: Object.fromEntries(
			Object.entries(props).map(([k, v]) => {
				const { __optional: _drop, ...rest } = v;
				return [k, rest];
			}),
		),
		required: Object.entries(props)
			.filter(([, v]) => !(v as Record<string, unknown>).__optional)
			.map(([k]) => k),
	}),
};

function textResult(text: string) {
	return { content: [{ type: "text" as const, text }], details: undefined };
}

function answerResult(answer: string) {
	return textResult(answer.trim() ? `Lead answered: ${answer}` : `The lead's answer was empty. ${NO_APPROVAL}`);
}

function clampTimeoutMinutes(v: unknown): number {
	const m = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : DEFAULT_TIMEOUT_MINUTES;
	return Math.min(MAX_TIMEOUT_MINUTES, Math.max(MIN_TIMEOUT_MINUTES, m));
}

/**
 * Registers `ask_lead` and `report_lead` on pi when env carries a mailbox dir
 * (readTaskEnv(env).mailbox); otherwise registers nothing.
 */
export function registerChildComm(
	pi: { registerTool(tool: Record<string, unknown>): unknown },
	env: Record<string, string | undefined> = process.env,
	deps: ChildCommDeps = {},
): void {
	const mailbox = readTaskEnv(env).mailbox;
	if (!mailbox) return;
	const Type = deps.Type ?? (FallbackType as unknown as typeof TypeBoxModule.Type);
	const dir = mailbox;
	const postQuestion = deps.postQuestion ?? defaultPostQuestion;
	const waitForAnswer = deps.waitForAnswer ?? defaultWaitForAnswer;
	const postReport = deps.postReport ?? defaultPostReport;
	const expireQuestion = deps.expireQuestion ?? defaultExpireQuestion;

	// One last synchronous read of answers/<id>.json before expiring on timeout, so an
	// answer written at the deadline is still returned instead of being orphaned.
	function readLateAnswer(mailboxDir: string, id: string): string | undefined {
		if (!id || id.includes("/") || id.includes("\\") || id.includes("..") || id.startsWith(".")) return undefined;
		try {
			const v = JSON.parse(fs.readFileSync(path.join(mailboxDir, "answers", `${id}.json`), "utf8"));
			return typeof v?.answer === "string" ? v.answer : undefined;
		} catch {
			return undefined;
		}
	}

	pi.registerTool({
		name: "ask_lead",
		label: "Ask Lead",
		description: [
			"Ask the lead for a decision you cannot safely make yourself.",
			"Use only when you cannot proceed safely without the lead's decision: otherwise decide yourself and state the assumption in your final report.",
			"Ask one question at a time; this call blocks until the lead answers or the timeout passes. No answer is not approval.",
			"Keep the question short and give concrete options to choose from.",
		].join(" "),
		parameters: Type.Object({
			question: Type.String({
				description: "The question for the lead. Keep it short, with concrete options when possible.",
			}),
			timeoutMinutes: Type.Optional(
				Type.Number({
					description: `Minutes to wait for the lead's answer. Default ${DEFAULT_TIMEOUT_MINUTES}, clamped to ${MIN_TIMEOUT_MINUTES}-${MAX_TIMEOUT_MINUTES}.`,
				}),
			),
		}),
		async execute(
			_id: string,
			params: { question: string; timeoutMinutes?: number },
			signal?: AbortSignal,
		) {
			if (signal?.aborted) return textResult(ASK_LEAD_CANCELLED);
			const minutes = clampTimeoutMinutes(params.timeoutMinutes);
			const id = postQuestion(dir, params.question);
			const answer = await waitForAnswer(dir, id, {
				timeoutMs: minutes * 60_000,
				pollMs: deps.pollMs ?? 1000,
				signal,
				now: deps.now ?? Date.now,
				sleep: deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms))),
			});
			if (answer !== undefined) return answerResult(answer);
			if (signal?.aborted) {
				expireQuestion(dir, id, "aborted");
				return textResult(ASK_LEAD_CANCELLED);
			}
			const late = readLateAnswer(dir, id);
			if (late !== undefined) return answerResult(late);
			if (!expireQuestion(dir, id, "timeout")) {
				const veryLate = readLateAnswer(dir, id);
				if (veryLate !== undefined) return answerResult(veryLate);
			}
			return textResult(`No answer from the lead within ${minutes} minutes. ${NO_APPROVAL}`);
		},
	});

	pi.registerTool({
		name: "report_lead",
		label: "Report Lead",
		description:
			"Send the lead a progress note about an important intermediate finding. " +
			"Fire-and-forget: returns at once without waiting for a reply. " +
			"Use for important intermediate findings, not routine progress.",
		parameters: Type.Object({
			text: Type.String({ description: "The finding to report to the lead." }),
		}),
		async execute(_id: string, params: { text: string }) {
			postReport(dir, params.text);
			return textResult("Sent to the lead.");
		},
	});
}
