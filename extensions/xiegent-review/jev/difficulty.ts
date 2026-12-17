/**
 * Difficulty routing on Jev: one classifier call carrying three questions, fail-open.
 *
 * The shape follows claude-code-templates' jev-model-router mod: one request asks the tier, the
 * effort, and the risk together, so the answer costs one round trip. Any failure (no registry,
 * provider error, timeout, or an answer that does not fit) returns null; the caller then keeps its
 * own default. This function never throws and never blocks a turn for longer than `timeoutMs`.
 *
 * Thinking is decided in absolute terms, because the caller passes no default level to compare
 * against: mechanical -> low, ordinary -> medium, hard -> max, and the effort answer moves that
 * level one step along low|medium|high|max (mechanical with effort > 0.7 becomes medium, hard with
 * effort < 0.3 becomes high). The bars are asymmetric, as in the original mod: a step up needs
 * confidence 0.3 or more, while a step down needs 0.6 or more, because routing too weak is the
 * expensive mistake. A backend that reports no confidence at all may still step up and never down.
 * A risk probability above 0.7 overrides everything with `max`.
 *
 * `minimal` and `xhigh` are part of RouteDecision for callers whose models have those levels; this
 * router produces low, medium, high, and max only.
 *
 * The log line carries the tier, the effort, and the risk probability, and never names a provider
 * or model or repeats the text it was given.
 */
import { isOff } from "../../shared/flags.ts";
import { classifyJev } from "../../shared/jev-fallback.ts";
import { redactText } from "../../shared/redact.ts";

export interface RouteDecision {
	thinking: "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
	tier: "mechanical" | "ordinary" | "hard";
	/** Jev's confidence in the tier: its `confidence` field, else the top probability, else null. */
	confidence: number | null;
	/** True when the risk answer (probability > 0.7) forced `max`. */
	risky: boolean;
	/** Tier probabilities from the Jev answer; null when the answer carries none. Drives model routing via routeModel. */
	tierProbs: { mechanical: number; ordinary: number; hard: number } | null;
	/** True only when the Jev answer's `probabilities.hard` was a finite number (a missing tier fills with 0 in tierProbs). */
	hardReported: boolean;
	/** One-line summary, e.g. `jev: tier hard (0.81) · effort 0.7 · risky 0.05 → max`. */
	log: string;
}

const DEFAULT_TIMEOUT_MS = 3000;
/** Confidence a step up needs; a backend that reports none may still step up. */
const UPGRADE_MIN_CONFIDENCE = 0.3;
/** Confidence a step down needs; without a reported confidence no step down happens. */
const DOWNGRADE_MIN_CONFIDENCE = 0.6;
/** A risk probability above this forces `max`, whatever the other answers say. */
const RISKY_ABOVE = 0.7;
/** Estimated threshold: a reported P(hard) at or below this counts as light. */
const LIGHT_HARD_MAX = 0.3;
/** The effort score moves the tier's level one step above/below these values. */
const EFFORT_HIGH = 0.7;
const EFFORT_LOW = 0.3;
/** The text sent to Jev: the tail of a long prompt rarely changes the answer, and the call is capped at 3 s. */
const STATE_CHARS = 8000;

const LEVELS = ["low", "medium", "high", "max"] as const;
const TIER_LEVEL = { mechanical: 0, ordinary: 1, hard: 3 } as const;

/** One request, three parallel questions. No criterion names or hints at a model. */
const QUESTIONS = {
	tier: {
		type: "choice",
		instructions: "How hard is the engineering work this text asks for? Judge the work it asks for, not how it is worded.",
		criteria: {
			mechanical: "Mechanical and local: one or two files, edits that are already fully specified, configuration, documentation, version control, or running given commands.",
			ordinary: "Ordinary engineering: new logic that follows existing patterns, a small feature, tests, a refactor, or debugging with a known cause.",
			hard: "Hard or high-stakes: subtle design, changes across several modules, concurrency, security, data integrity, performance, debugging an unknown cause, or a decision that is expensive to undo.",
		},
	},
	effort: {
		type: "score",
		instructions: "How much step-by-step reasoning does this work need before acting?",
		criteria: [
			"None: the text states the exact edit or command to run.",
			"Little: one obvious step follows from reading a single file.",
			"Some: a few steps have to be ordered after inspecting the code.",
			"Much: the plan needs several dependent steps, and one wrong step wastes the attempt.",
			"Deep: the approach itself has to be designed and checked, with no obvious first step.",
		],
	},
	risky: {
		type: "bool",
		instructions: "Does carrying out this text touch production systems, money, credentials, or state that cannot be undone?",
		criteria: {
			true: "It touches a live service, spends or moves money, reads or changes credentials or secrets, or destroys state that cannot be recovered.",
			false: "It stays in the working tree, a branch, tests, documentation, or another local, reversible change.",
		},
	},
} as const;

const isRecord = (v: unknown): v is Record<string, any> => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Jev's confidence in a choice answer: its `confidence` field, else the top probability, else null. */
function confidenceOf(answer: Record<string, any>): number | null {
	const reported = finite(answer.confidence);
	if (reported !== null) return reported;
	const probabilities = isRecord(answer.probabilities)
		? Object.values(answer.probabilities)
				.map(finite)
				.filter((p): p is number => p !== null)
		: [];
	return probabilities.length ? Math.max(...probabilities) : null;
}

/** Tier probabilities from a choice answer; null when it carries none. Missing tiers fill with 0. */
function tierProbsOf(answer: Record<string, any>): RouteDecision["tierProbs"] {
	if (!isRecord(answer.probabilities)) return null;
	const m = finite(answer.probabilities.mechanical);
	const o = finite(answer.probabilities.ordinary);
	const h = finite(answer.probabilities.hard);
	if (m === null && o === null && h === null) return null;
	return { mechanical: m ?? 0, ordinary: o ?? 0, hard: h ?? 0 };
}

/** The tier, effort, and risk answers as one decision; null when any of them is missing or malformed. */
function decide(res: any): RouteDecision | null {
	if (!isRecord(res) || res.stopReason !== "stop") return null;
	const answers: Record<string, any> = isRecord(res.answers) ? res.answers : {};
	const choice = answers.tier?.choice;
	if (typeof choice !== "string" || !Object.hasOwn(TIER_LEVEL, choice)) return null;
	const tier = choice as RouteDecision["tier"];
	const score = finite(answers.effort?.score);
	const risk = finite(answers.risky?.probability);
	if (score === null || risk === null) return null;

	const confidence = confidenceOf(isRecord(answers.tier) ? answers.tier : {});
	// A score is the expected level index, 0..criteria.length-1, so 0 means no reasoning and 1 the deepest.
	const effort = Math.min(1, Math.max(0, score / (QUESTIONS.effort.criteria.length - 1)));

	let level: number = TIER_LEVEL[tier];
	let note = "";
	if (effort > EFFORT_HIGH) {
		if (level < LEVELS.length - 1) {
			if (confidence === null || confidence >= UPGRADE_MIN_CONFIDENCE) level += 1;
			else note = " (up blocked)";
		}
	} else if (effort < EFFORT_LOW) {
		if (level > 0) {
			if (confidence !== null && confidence >= DOWNGRADE_MIN_CONFIDENCE) level -= 1;
			else note = " (down blocked)";
		}
	}
	const risky = risk > RISKY_ABOVE;
	const thinking = risky ? "max" : LEVELS[level];
	if (risky) note = " (risky)";
	const tierAnswer = isRecord(answers.tier) ? answers.tier : {};
	return {
		thinking,
		tier,
		confidence,
		risky,
		tierProbs: tierProbsOf(tierAnswer),
		hardReported: isRecord(tierAnswer.probabilities) && finite(tierAnswer.probabilities.hard) !== null,
		log: `jev: tier ${tier} (${confidence === null ? "n/a" : confidence.toFixed(2)}) · effort ${effort.toFixed(1)} · risky ${risk.toFixed(2)} → ${thinking}${note}`,
	};
}

/**
 * Model routing from a difficulty decision: `p` is the probability the work is not hard
 * (`1 - P(hard)`), and `simple` keeps today's threshold meaning (`P(simple) >= t` becomes
 * `P(hard) <= 1 - t`, with `P(complex)` approximated by `P(hard)`). Risky work is never simple;
 * a missing decision, missing probs, or unusable threshold is never simple (fail-open to the default).
 */
export function routeModel(decision: RouteDecision | null | undefined, threshold: number): { simple: boolean; p: number } {
	const hard = decision?.tierProbs ? finite(decision.tierProbs.hard) : null;
	const p = hard === null ? 0 : 1 - hard;
	const t = finite(threshold);
	const simple = !!decision && !decision.risky && hard !== null && t !== null && hard <= 1 - t;
	return { simple, p };
}

/** True only for a light decision: a reported P(hard) at or below the estimated threshold, and not risky. */
export function isLightDecision(d: RouteDecision | null): boolean {
	return d !== null && d.hardReported && d.tierProbs !== null && d.tierProbs.hard <= LIGHT_HARD_MAX && d.risky === false;
}

/** The promise's value, or undefined once `ms` has passed. The timer is always cleared. */
async function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<undefined>((resolve) => {
				timer = setTimeout(() => resolve(undefined), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Rates `text` with one Jev call and returns the thinking level to use, or null when the routing is
 * off (`XIEGENT_DIFFICULTY=off`), the text is empty, no registry is given, or the call fails, times
 * out, or answers something unexpected. Every null means "keep the caller's own default".
 * `deps.timeoutMs` caps the whole provider chain and defaults to 3000.
 */
export async function classifyDifficulty(text: string, deps?: { registry?: any; timeoutMs?: number; ignoreOff?: boolean }): Promise<RouteDecision | null> {
	if (!deps?.ignoreOff && isOff("XIEGENT_DIFFICULTY")) return null;
	if (typeof text !== "string" || text.trim() === "") return null;
	const registry = deps?.registry;
	if (!registry) return null;
	const timeoutMs = deps?.timeoutMs !== undefined && Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS;
	try {
		const res = await withTimeout(
			classifyJev(registry, { state: { text: redactText(text).slice(0, STATE_CHARS) }, questions: QUESTIONS }, { maxRetries: 0, timeoutMs, signal: AbortSignal.timeout(timeoutMs) }),
			timeoutMs,
		);
		return decide(res);
	} catch {
		return null; // fail-open: a broken classifier must never fail or delay the turn
	}
}
