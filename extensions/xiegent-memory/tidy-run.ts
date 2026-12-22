import type { Proposal } from "./store.ts";
import type { TidyNoteInput } from "./tidy.ts";
import { isValidTarget, normalizeProposalTarget } from "./reflect-run.ts";
import { runModelChild, type ModelChildOpts } from "./model-child-run.ts";

export const TIDY_NO_NOTES = "(no notes)";

/**
 * One `<notes>` entry of the tidy prompt. buildTidyPrompt joins these with "\n"
 * (TIDY_NO_NOTES when there are none): createTidier sizes the prompt from that.
 */
export function tidyNoteLine(n: TidyNoteInput): string {
	const recall = `ageDays=${n.ageDays} recallCount=${n.recallCount} daysSinceRecall=${n.daysSinceRecall ?? "never"} retention=${n.retention.toFixed(3)}`;
	const head = `- ${n.scope}/notes/${n.name}: ${n.description} (${n.bytes} bytes, ${recall})`;
	return n.body !== undefined ? `${head}\n<body>\n${n.body}\n</body>` : head;
}

/**
 * Full instructions for the tool-less tidy child. The child sees both rules
 * files and the notes list (plus bodies for mechanically chosen candidates)
 * and answers with ONLY a JSON array of Proposal objects ([] when nothing
 * needs tidying).
 */
export function buildTidyPrompt(input: {
	rules: { scope: string; text: string }[];
	notes: TidyNoteInput[];
	maxArchivePerRun?: number;
	maxProposals?: number;
}): string {
	const maxArchivePerRun = input.maxArchivePerRun ?? 3;
	const maxProposals = input.maxProposals ?? 12;
	const rules =
		input.rules.length > 0
			? input.rules.map((r) => `<${r.scope}-rules>\n${r.text}\n</${r.scope}-rules>`).join("\n\n")
			: "(no rules)";
	const notes = input.notes.length > 0 ? input.notes.map(tidyNoteLine).join("\n") : TIDY_NO_NOTES;
	return [
		"You are the tidy step for long-term memory. Read the rules and the notes and propose cleanup.",
		"",
		"Answer with ONLY a JSON array of Proposal objects (no prose, no fences outside the array is fine but bare JSON is preferred).",
		'Each Proposal is {scope: "global"|"project", target: "rules:all"|"rules:coding"|"rules:review"|"notes/<name>.md", action: "add"|"replace"|"remove"|"archive", text?, old?, reason}.',
		'"reason" (one line explaining why) is required on every proposal.',
		"Answer [] when nothing needs tidying.",
		"",
		"Judgment rules (Mem0-style ADD/UPDATE/DELETE/NOOP, expressed as Proposal add/replace/remove):",
		"- overlapping rules merge into one line (UPDATE via replace)",
		"- contradictory rules keep the more specific or more recent side and delete the other (DELETE via remove)",
		"- a rule (or part of a rule) whose problem is explicitly recorded as resolved in this input is deleted (DELETE via remove) or cut down to the part still needed (UPDATE via replace). Explicit evidence is only: a resolved marker on the rule line itself ([해결], [해결됨], [resolved]), or a note in <notes> whose description or body says that same problem was fixed or merged (해결됨, 해결, resolved, fixed, merged, PR #n). Name that evidence (the marker or the note path) in reason.",
		"- never delete a rule only because it is old or seems fixed: without such written evidence in this input, keep it. The 사용자 지시/사용자 결정 ban below still wins over resolved evidence.",
		"- a rule with long details moves to a note and the rule line becomes a short pointer (replace the rule, add the note)",
		"- never replace or remove a rules line that contains 사용자 지시 or 사용자 결정: a batch with such a proposal is rejected whole",
		`- at most ${maxProposals} proposals in total per run`,
		"",
		"Notes (you only see bodies for mechanically chosen candidates):",
		"- decide keep (no proposal) / archive / merge (add one merged note, archive the rest)",
		"- notes are NEVER deleted: use action archive with target notes/<name>.md, never remove",
		"- one-off facts past their deadline (a temporary measure until a date, etc.) are archived",
		`- archive at most ${maxArchivePerRun} notes in this run; a batch with more archives is rejected whole. Pick the clearest ${maxArchivePerRun} and leave the rest for a later run.`,
		"",
		rules,
		"",
		"<notes>",
		notes,
		"</notes>",
		"",
		"Now output ONLY the JSON array of proposals. No headings, no prose before or after.",
	].join("\n");
}

function isNotesTarget(target: unknown): boolean {
	return typeof target === "string" && target.startsWith("notes/");
}

/**
 * Parses the child's answer: a bare JSON array, or one wrapped in a ```json
 * fence. Throws a clear Error on invalid JSON, a non-array, or any item with
 * a wrong shape. Notes may only be archived, never removed; every proposal
 * needs a one-line reason.
 */
export function parseTidyProposals(text: string): Proposal[] {
	const candidates = [text.trim()];
	const fence = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(text);
	if (fence) candidates.push(fence[1].trim());
	const lines = text.split("\n");
	const open = lines.findIndex((l) => l.trim().startsWith("```"));
	const close = lines.map((l) => l.trim()).lastIndexOf("```");
	if (open >= 0 && close > open) candidates.push(lines.slice(open + 1, close).join("\n").trim());
	let parsed: unknown;
	let firstError: Error | undefined;
	let sawNonArray = false;
	const tryParse = (c: string): boolean => {
		try {
			const v: unknown = JSON.parse(c);
			if (Array.isArray(v)) {
				parsed = v;
				return true;
			}
			sawNonArray = true;
		} catch (e) {
			firstError ??= e as Error;
		}
		return false;
	};
	if (!candidates.some(tryParse)) {
		// legacy target: first fence body, else the whole answer; bracket slice only when its syntax fails
		const raw = (fence ? fence[1] : text).trim();
		let legacySyntaxFailed = false;
		try {
			JSON.parse(raw);
		} catch {
			legacySyntaxFailed = true;
		}
		const start = raw.indexOf("[");
		const end = raw.lastIndexOf("]");
		if (legacySyntaxFailed && start >= 0 && end > start) tryParse(raw.slice(start, end + 1));
	}
	if (!parsed && !sawNonArray) throw new Error(`tidy: invalid JSON: ${firstError?.message}`);
	if (!Array.isArray(parsed)) throw new Error("tidy: expected a JSON array of proposals");
	return parsed.map((item: unknown, i: number): Proposal => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error(`tidy: proposal ${i}: must be an object`);
		}
		const p = item as Record<string, unknown>;
		if (p.scope !== "global" && p.scope !== "project") {
			throw new Error(`tidy: proposal ${i}: unknown scope ${JSON.stringify(p.scope)}`);
		}
		if (p.action !== "add" && p.action !== "replace" && p.action !== "remove" && p.action !== "archive") {
			throw new Error(`tidy: proposal ${i}: unknown action ${JSON.stringify(p.action)}`);
		}
		const target = typeof p.target === "string" ? normalizeProposalTarget(p.target) : p.target;
		if (!isValidTarget(target)) {
			throw new Error(`tidy: proposal ${i}: bad target ${JSON.stringify(p.target)}`);
		}
		p.target = target;
		if (typeof p.reason !== "string" || !p.reason.trim()) {
			throw new Error(`tidy: proposal ${i}: "reason" is required`);
		}
		if (p.action === "archive" && !isNotesTarget(p.target)) {
			throw new Error(`tidy: proposal ${i}: archive is only for notes targets`);
		}
		if (p.action === "remove" && isNotesTarget(p.target)) {
			throw new Error(`tidy: proposal ${i}: notes must be archived, not removed`);
		}
		if (p.action === "add" && (typeof p.text !== "string" || !p.text.trim())) {
			throw new Error(`tidy: proposal ${i}: add needs "text"`);
		}
		if (p.action === "replace" && (typeof p.old !== "string" || !p.old || typeof p.text !== "string" || !p.text)) {
			throw new Error(`tidy: proposal ${i}: replace needs "old" and "text"`);
		}
		if (p.action === "remove" && (typeof p.old !== "string" || !p.old)) {
			throw new Error(`tidy: proposal ${i}: remove needs "old"`);
		}
		return item as Proposal;
	});
}

export type RunTidyOpts = ModelChildOpts;

/** Runs one tool-less tidy child and resolves with its final assistant text. */
export function runTidyModel(prompt: string, opts: RunTidyOpts): Promise<string> {
	return runModelChild("tidy", prompt, opts);
}
