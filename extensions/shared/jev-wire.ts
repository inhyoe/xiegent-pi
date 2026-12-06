/**
 * Pure Jev wire format helpers and Colab `/v1/judge` client pre-processing.
 * No pi imports: shared between `extensions/xiegent-review/jev/index.ts` and `extensions/shared/jev-fallback.ts`.
 */

const DEFAULT_LABEL = "Command Code System One";
export const COLAB_JUDGE_MODEL = "colab/qwen3-reranker";
export const COLAB_STATE_MAX_CHARS = 16_384;
export const COLAB_STATE_HEAD_CHARS = 12_288;
export const COLAB_STATE_TAIL_CHARS = 4_000;
const TRUNCATE_MARKER = "\n...[truncated]\n";

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);

const num = (v: unknown, field: string, label: string): number => {
	if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`${label} returned an invalid ${field}`);
	return v;
};

/** Converts caller questions to Jev wire format (`bool` travels as `"noul"`). */
export function wireRequest(context: any): { state: unknown; questions: Record<string, any> } {
	const questions = Object.fromEntries(
		Object.entries(context?.questions ?? {}).map(([id, q]: [string, any]) => [
			id,
			q?.type === "bool" ? { ...q, type: "noul" } : q,
		]),
	);
	return { state: context?.state, questions };
}

/** Parses wire `answers` back into Jev caller format (`noul` becomes `{ type: "bool", probability }`). */
export function parseAnswers(raw: unknown, context: any, label = DEFAULT_LABEL): Record<string, any> {
	if (!isRecord(raw)) throw new Error(`${label} returned an unexpected response`);
	const out: Record<string, any> = {};
	for (const [id, q] of Object.entries(context?.questions ?? {}) as [string, any][]) {
		const a = raw[id];
		if (!isRecord(a)) throw new Error(`${label} did not return an answer for ${id}`);
		if (q?.type === "choice") {
			if (a.type !== "choice" || typeof a.choice !== "string") {
				throw new Error(`${label} did not return a choice answer for ${id}`);
			}
			const probabilities = Object.fromEntries(
				Object.entries(isRecord(a.probabilities) ? a.probabilities : {}).map(([k, p]) => [
					k,
					num(p, `probability for ${id}.${k}`, label),
				]),
			);
			out[id] = {
				type: "choice",
				choice: a.choice,
				probabilities,
				confidence: num(a.confidence, `confidence for ${id}`, label),
			};
		} else if (q?.type === "score") {
			if (a.type !== "score") throw new Error(`${label} did not return a score answer for ${id}`);
			out[id] = {
				type: "score",
				score: num(a.score, `score for ${id}`, label),
				confidence: num(a.confidence, `confidence for ${id}`, label),
			};
		} else {
			if (a.type !== "noul") throw new Error(`${label} did not return a bool answer for ${id}`);
			out[id] = { type: "bool", probability: num(a.noul, `probability for ${id}`, label) };
		}
	}
	return out;
}

/** Strips NUL and ASCII control chars other than `\t` (0x09) and `\n` (0x0a). */
export function stripJudgeControlChars(text: string): string {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Neutralizes literal `<untrusted_state>` / `</untrusted_state>` tags without `&<>` HTML escaping. */
function neutralizeBoundaryTags(text: string): string {
	return text.replace(/<\/?\s*untrusted_state(?:\s[^>]*)?>/gi, (match) =>
		match.startsWith("</") ? "[/untrusted_state]" : "[untrusted_state]",
	);
}

function sanitizeJsonStrings(value: unknown, seen = new WeakSet<object>()): unknown {
	if (typeof value === "string") return stripJudgeControlChars(value);
	if (value === null || typeof value !== "object") return value;
	if (seen.has(value)) return "[circular]";
	seen.add(value);
	if (Array.isArray(value)) return value.map((item) => sanitizeJsonStrings(item, seen));
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) out[stripJudgeControlChars(k)] = sanitizeJsonStrings(v, seen);
	return out;
}

function serializeState(rawState: unknown): string {
	if (rawState === undefined) return "";
	if (typeof rawState === "string") return stripJudgeControlChars(rawState);
	try {
		return stripJudgeControlChars(JSON.stringify(sanitizeJsonStrings(rawState)) ?? "");
	} catch {
		return stripJudgeControlChars(String(rawState));
	}
}

function sanitizeQuestion(q: unknown): unknown {
	if (!isRecord(q)) return q;
	const next: Record<string, unknown> = { ...q };
	if (typeof next.instructions === "string") next.instructions = stripJudgeControlChars(next.instructions);
	if (typeof next.question === "string") next.question = stripJudgeControlChars(next.question);
	if (Array.isArray(next.criteria)) {
		next.criteria = next.criteria.map((c) => (typeof c === "string" ? stripJudgeControlChars(c) : c));
	} else if (isRecord(next.criteria)) {
		const criteriaOut: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(next.criteria)) {
			criteriaOut[stripJudgeControlChars(k)] = typeof v === "string" ? stripJudgeControlChars(v) : v;
		}
		next.criteria = criteriaOut;
	}
	if (Array.isArray(next.choices)) {
		next.choices = next.choices.map((c) => (typeof c === "string" ? stripJudgeControlChars(c) : c));
	}
	return next;
}

/**
 * Prepares a `/v1/judge` request body from a Jev context (design R8.2):
 * serializes non-string `state`, strips NUL/control chars, neutralizes boundary tags
 * (without `&<>` HTML escaping, which the server performs), and truncates `state` > 16,384 chars.
 */
export function prepareColabJudgeRequest(context: any): {
	model: string;
	state: string;
	questions: Record<string, unknown>;
} {
	const wired = wireRequest(context);
	let state = neutralizeBoundaryTags(serializeState(wired.state));
	if (state.length > COLAB_STATE_MAX_CHARS) {
		state = neutralizeBoundaryTags(
			`${state.slice(0, COLAB_STATE_HEAD_CHARS)}${TRUNCATE_MARKER}${state.slice(-COLAB_STATE_TAIL_CHARS)}`,
		);
	}
	const questions: Record<string, unknown> = {};
	for (const [id, q] of Object.entries(wired.questions)) {
		questions[stripJudgeControlChars(id)] = sanitizeQuestion(q);
	}
	return { model: COLAB_JUDGE_MODEL, state, questions };
}
