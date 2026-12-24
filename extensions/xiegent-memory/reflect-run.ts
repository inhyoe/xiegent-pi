import { SCOPE_CAP, type Proposal } from "./store.ts";
import { REFLECT_MARKER_LINE } from "./consent.ts";
import type { ReflectionInput } from "./reflect.ts";
import { runModelChild, type ModelChildOpts } from "./model-child-run.ts";
import { escapeXmlTags } from "./wiki.ts";

/**
 * Full instructions for the tool-less Reflection child. The child sees the
 * masked conversation, both rules files, and the notes list, and answers with
 * ONLY a JSON array of Proposal objects ([] when nothing is worth saving).
 */
export function buildReflectionPrompt(input: ReflectionInput): string {
	const notes = input.notes.length > 0 ? input.notes.join("\n") : "(no notes)";
	const cap = SCOPE_CAP.toLocaleString("en-US");
	const { rulesBytes } = input;
	const ruleUsage = rulesBytes ? (["global", "project"] as const).flatMap((scope) => [
		`- ${scope} rules: ${rulesBytes[scope].toLocaleString("en-US")} of ${cap} bytes`,
		...(rulesBytes[scope] >= SCOPE_CAP
			? [`- For ${scope} rules, do not add rules lines to this scope; use replace or remove to shrink it, or save as a note.`]
			: [`- For ${scope} rules, ${(SCOPE_CAP - rulesBytes[scope]).toLocaleString("en-US")} bytes left (a Korean character takes 3 UTF-8 bytes). A batch that would leave this scope's rules above the cap fails whole and saves nothing. When adding rules lines, stay within the bytes left, shorten the lines, merge with replace/remove, or save details as a note.`]),
	]) : [];
	const nearCap = input.nearCap.length > 0
		? input.nearCap
				.map(
					(scope) =>
						`Near-cap cleanup for ${scope}: the ${scope} rules are over 80% of the ${cap}-byte cap, so also merge duplicates and remove stale lines there with replace/remove.`,
				)
				.join("\n")
		: "";
	return [
		"You are the Reflection step for long-term memory. Read the conversation and propose durable memories.",
		"",
		"Answer with ONLY a JSON array of Proposal objects (no prose, no fences outside the array is fine but bare JSON is preferred).",
		'Each Proposal is {scope: "global"|"project", target: "rules:all"|"rules:coding"|"rules:review"|"notes/<name>.md", action: "add"|"replace"|"remove", text?, old?, reason?}.',
		'Answer [] when nothing is worth saving.',
		"",
		"Worth saving:",
		"- preferences the user stated or repeated",
		"- settled decisions",
		"- a failure and how it was solved (save as a note)",
		"- an approach the user praised or approved, with what made it work (save as a note so it can be repeated)",
		"- prioritize items where not knowing would lead to repeating the same mistake next time",
		"- prioritize items that would take more than a minute to look up again",
		"",
		"Not worth saving:",
		"- one-off task details",
		"- guesses",
		"- anything already in the rules",
		"- secrets or credentials (never save passwords, tokens, keys, or anything secret-shaped)",
		"",
		"Existing rules lines:",
		"- do not add a rules line for a mistake an existing rules line already covers: if that line's wording did not cover this case, widen it with replace; otherwise propose a note naming the file that should change and the check it is missing",
		"- when a line of the same kind of mistake exists, prefer replace over add",
		"- if a new decision contradicts an existing rules line, replace that line instead of adding another; skip the proposal if the line contains 사용자 지시 or 사용자 결정",
		"- never replace or remove a rules line that contains 사용자 지시 or 사용자 결정: a batch with such a proposal is rejected whole",
		REFLECT_MARKER_LINE,
		"",
		"Where to save:",
		'- scope "global" for preferences that apply everywhere, scope "project" for this repository',
		'- target "rules:coding" only for a rule an implementation child must follow while it writes code, "rules:review" only for a rule a reviewer child must follow, and "rules:all" for everything else (it reaches the lead session only)',
		'- target "notes/<name>.md" for experience notes such as a failure and how it was solved',
		"- one short imperative line per rules item",
		'- replace/remove need "old" copied exactly from the current file',
		...ruleUsage,
		...(nearCap ? ["", nearCap] : []),
		...(input.lastError ? [
			"",
			'Avoid repeating the previous error. If "old" did not match exactly once, copy "old" exactly from the current file and include more of the line to make it unique.',
			"<last-error>",
			escapeXmlTags(input.lastError),
			"</last-error>",
		] : []),
		"",
		"<conversation>",
		input.conversation,
		"</conversation>",
		"",
		"<global-rules>",
		input.rules.global,
		"</global-rules>",
		"",
		"<project-rules>",
		input.rules.project,
		"</project-rules>",
		"",
		"<notes>",
		notes,
		"</notes>",
	].join("\n");
}

/**
 * Collapses repeated leading `notes/` prefixes (`notes/notes/x.md`,
 * `notes/notes/notes/x.md`) to a single `notes/` prefix, leaving
 * `notes/notes.md` and non-notes targets untouched.
 */
export function normalizeProposalTarget(target: string): string {
	return target.replace(/^(?:notes\/){2,}/, "notes/");
}

export function isValidTarget(target: unknown): target is string {
	if (typeof target !== "string") return false;
	if (/^rules:(all|coding|review)$/.test(target)) return true;
	const m = target.match(/^notes\/(.+)$/);
	if (!m) return false;
	const name = m[1];
	if (!name.endsWith(".md") || name === ".md" || name.startsWith(".") || name.includes("/") || name.includes("\\")) return false;
	return true;
}

/**
 * Parses the child's answer: a bare JSON array, or one wrapped in a ```json
 * fence. Throws a clear Error on invalid JSON, a non-array, or any item with
 * a wrong shape.
 */
export function parseProposals(text: string): Proposal[] {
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
	for (const c of candidates) {
		try {
			const v: unknown = JSON.parse(c);
			if (Array.isArray(v)) {
				parsed = v;
				break;
			}
			sawNonArray = true;
		} catch (e) {
			firstError ??= e as Error;
		}
	}
	if (!parsed && !sawNonArray) throw new Error(`reflection: invalid JSON: ${firstError?.message}`);
	if (!Array.isArray(parsed)) throw new Error("reflection: expected a JSON array of proposals");
	return parsed.map((item: unknown, i: number): Proposal => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error(`reflection: proposal ${i}: must be an object`);
		}
		const p = item as Record<string, unknown>;
		if (p.scope !== "global" && p.scope !== "project") {
			throw new Error(`reflection: proposal ${i}: unknown scope ${JSON.stringify(p.scope)}`);
		}
		if (p.action !== "add" && p.action !== "replace" && p.action !== "remove") {
			throw new Error(`reflection: proposal ${i}: unknown action ${JSON.stringify(p.action)}`);
		}
		const target = typeof p.target === "string" ? normalizeProposalTarget(p.target) : p.target;
		if (!isValidTarget(target)) {
			throw new Error(`reflection: proposal ${i}: bad target ${JSON.stringify(p.target)}`);
		}
		p.target = target;
		if (p.action === "add" && (typeof p.text !== "string" || !p.text.trim())) {
			throw new Error(`reflection: proposal ${i}: add needs "text"`);
		}
		if (p.action === "replace" && (typeof p.old !== "string" || !p.old || typeof p.text !== "string" || !p.text)) {
			throw new Error(`reflection: proposal ${i}: replace needs "old" and "text"`);
		}
		if (p.action === "remove" && (typeof p.old !== "string" || !p.old)) {
			throw new Error(`reflection: proposal ${i}: remove needs "old"`);
		}
		return item as Proposal;
	});
}

export type RunReflectionOpts = ModelChildOpts;

/** Runs one tool-less Reflection child and resolves with its final assistant text. */
export function runReflection(prompt: string, opts: RunReflectionOpts): Promise<string> {
	return runModelChild("reflection", prompt, opts);
}
