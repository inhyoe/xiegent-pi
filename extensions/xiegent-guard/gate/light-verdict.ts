/**
 * Light mode's follow-up judging (pi issue #49; ported from xiegent-agy's plan gate, P12b/P12c).
 *
 * A message that only answers ("yes", "ok go ahead", "the second option") must not be rated light on its own words
 * and so let a heavy request that the model asked about through the plan gate. Each user message is judged here with
 * what came before it:
 * - A message that Jev clearly says asks for new work starts a task and is rated alone, and its rating is the task's.
 *   When something came before it (messages never rated, or a heavy task) it does not clear that by being light alone
 *   ("Great, now please implement it."): it is rated together with them. EXCEPT when Jev clearly says (a second
 *   question, asked at the same time) that it is a separate task that says nothing of the earlier ones: then it is rated
 *   alone, but it does NOT take the earlier task's place (a later "implement it" may still mean that one).
 * - Every other message (a reply, a confirmation, a choice, or one that Jev gave no answer for) goes on with the task
 *   before it: it never gets a rating of its own. The task's rating must not be heavy, and the task and the user's
 *   messages since are rated together. With nothing before it there is nothing to rate it by: it opens nothing.
 * Pure of pi: the classifier calls come in through `deps`; the memory is handed in and a new one handed back.
 */
import { isLightDecision, type RouteDecision } from "../../xiegent-review/jev/difficulty.ts";
import { redactText } from "../../shared/redact.ts";

/** The text sent to Jev is cut to this many characters (after masking the whole message). */
export const LIGHT_STATE_CHARS = 8000;
/** Over the budget the oldest short message goes first; the newest message always stays. */
export const RECENT_BUDGET = 8000;
export const RECENT_MAX = 24;
/** A message keeps its first and last MESSAGE_KEEP / 2 characters: a request often ends with the actual task. */
export const MESSAGE_KEEP = 2000;
export const SHORT_MESSAGE = 80;
/** How sure Jev must be that a message is a separate task: below this the earlier messages still count. */
export const SEPARATE_MIN = 0.6;
/** Less budget than this left: no second round of calls (it would run over the deadline). */
const MIN_SECOND_ROUND_MS = 500;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Jev's question: does this message ask for new work? A reply, a confirmation or a choice does not. */
export const WORK_QUESTION = {
	work: {
		type: "bool",
		instructions:
			"Does this message ask for new work to be done: code to write or change, a command to run, something to look into? Answer false for a message that only replies to a question, confirms, declines, picks an option, or tells the assistant to continue.",
		criteria: { true: "It asks for new work.", false: "It only replies, confirms, declines, chooses or says to continue." },
	},
};

/** Jev's question: is this message a separate task that the earlier messages say nothing about? */
export const SEPARATE_QUESTION = {
	separate: {
		type: "bool",
		instructions:
			"Above are the user's earlier messages, then a new message. Is the new message a separate task that is unrelated to the earlier messages: it names its own files or subject and does not depend on them? Answer false when it continues, finishes, confirms or refers to the earlier work ('it', 'that', 'the plan', 'implement it', 'go ahead'), or when you are unsure.",
		criteria: { true: "A separate, self-contained task.", false: "It continues or refers to the earlier work, or it is unclear." },
	},
};

/** What light mode remembers between messages (all masked): the task under way, its rating, and the messages since. */
export interface LightMemory {
	/** The last message Jev said asks for work (the task under way). */
	anchor: string;
	/** The task's rating: true light, false heavy, null never rated. */
	workLight: boolean | null;
	/** The user's messages since the anchor, the current one last. */
	recent: string[];
}

export function emptyLightMemory(): LightMemory {
	return { anchor: "", workLight: null, recent: [] };
}

export interface LightDeps {
	/** The rating of one text (pi's classifyDifficulty), or null. */
	difficulty(text: string, timeoutMs: number): Promise<RouteDecision | null>;
	/** One Jev question set (pi's classifyJev), or null/undefined when it cannot be asked. */
	ask(context: { state: { text: string }; questions: unknown }, timeoutMs: number): Promise<{ stopReason?: unknown; answers?: Record<string, { probability?: unknown } | undefined> } | null | undefined>;
	now(): number;
}

/** A user message as it is kept and sent: control characters out, secrets masked over the whole text. */
export function maskedPrompt(prompt: string): string {
	return redactText(prompt.replace(CONTROL_CHARS, " "));
}

/** A kept message: cut to its two ends. */
export function cutMessage(text: string): string {
	return text.length <= MESSAGE_KEEP ? text : `${text.slice(0, MESSAGE_KEEP / 2)}\n[...]\n${text.slice(-(MESSAGE_KEEP / 2))}`;
}

/**
 * The messages that stay within the budget; the newest message always stays. With `keepFirst` (no task is rated yet: the
 * oldest message may be the heavy request nobody rated) the oldest message stays too, whatever its size.
 */
export function keepRecent(list: readonly string[], keepFirst = false): string[] {
	const out = [...list];
	const size = (): number => out.reduce((n, x) => n + x.length, 0);
	const floor = keepFirst ? 2 : 1;
	while (out.length > floor && (out.length > RECENT_MAX || size() > RECENT_BUDGET)) {
		const from = keepFirst ? 1 : 0;
		const short = out.slice(from, -1).findIndex((x) => x.length <= SHORT_MESSAGE);
		out.splice(short >= 0 ? short + from : from, 1);
	}
	return out;
}

/** The message as kept in memory: masked, then cut. Call this when the message arrives and add it to `recent`. */
export function keptMessage(prompt: string): string {
	return cutMessage(maskedPrompt(prompt));
}

function probability(res: Awaited<ReturnType<LightDeps["ask"]>>, name: string): number | undefined {
	const p = res?.stopReason === "stop" ? res.answers?.[name]?.probability : undefined;
	// A probability is between 0 and 1: anything else is no answer (a 7 must not read as "surely separate").
	return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1 ? p : undefined;
}

export interface LightOutcome {
	/** What the gate uses: a light decision allows, anything else (or null) keeps the plan block. */
	decision: RouteDecision | null;
	/** The memory after this message. */
	next: LightMemory;
	/** True when the message started a task (the file count of the task before ends). */
	newTask: boolean;
}

/**
 * Rates one user message. `memory.recent` already holds this message as its last entry (`keptMessage(prompt)`),
 * `startedAt` is when it arrived and `budgetMs` how long the whole rating may take from then.
 * Never throws for a failing classifier: every failure means "no rating" (the plan block stays).
 */
export async function judgeLightMessage(prompt: string, memory: LightMemory, deps: LightDeps, startedAt: number, budgetMs: number): Promise<LightOutcome> {
	const masked = maskedPrompt(prompt);
	const kept = cutMessage(masked);
	const asked = (name: "work", text: string, timeoutMs: number) => deps.ask({ state: { text }, questions: WORK_QUESTION }, timeoutMs).then((res) => probability(res, name)).catch(() => undefined);
	const [alone, workP] = await Promise.all([
		deps.difficulty(masked.slice(0, LIGHT_STATE_CHARS), budgetMs).catch(() => null),
		asked("work", masked.slice(0, LIGHT_STATE_CHARS), budgetMs),
	]);
	const whole = memory.recent.at(-1) === kept ? memory.recent : keepRecent([...memory.recent, kept], memory.anchor === "");
	const earlier = whole.slice(0, -1);
	const hasContext = earlier.length > 0 || memory.anchor !== "" || memory.workLight !== null;
	// Only a clear "yes, this asks for new work" starts a task; anything else, including no answer, goes on with the task before it.
	const newWork = workP !== undefined && workP >= 0.5;
	const followUp = !newWork && hasContext;
	const nothingToJudge = !newWork && !hasContext;
	const unjudged = earlier.length > 0;
	const heavyBefore = memory.workLight === false && memory.anchor !== "";
	const needsCheck = newWork && (unjudged || heavyBefore);
	const joined = (list: readonly string[]): string => [memory.anchor, ...list].filter((x) => x !== "").join("\n---\n");
	// A follow-up to a task already rated heavy is heavy without asking again.
	const settledHeavy = followUp && memory.workLight === false;
	const remaining = (): number => budgetMs - (deps.now() - startedAt);

	let decision: RouteDecision | null = alone;
	let separate = false;
	let together = false;
	if (settledHeavy) {
		decision = null;
	} else if (followUp) {
		together = true;
		const left = remaining();
		decision = left < MIN_SECOND_ROUND_MS ? null : await deps.difficulty(joined(whole), left).catch(() => null);
	} else if (needsCheck) {
		// Both answers are asked at once; the message's own rating (`alone`) is used only when Jev says "separate".
		const left = remaining();
		if (left < MIN_SECOND_ROUND_MS) {
			together = true;
			decision = null;
		} else {
			const [apart, combined] = await Promise.all([
				statesSeparate(deps, memory.anchor, earlier, kept, left),
				deps.difficulty(joined(whole), left).catch(() => null),
			]);
			separate = apart;
			together = !separate;
			decision = separate ? alone : combined;
		}
	}
	const light = isLightDecision(decision) && !nothingToJudge && (!followUp || memory.workLight !== false);
	// A message that states work and was rated together with what came before it, and is still heavy: that earlier task stays
	// the task under way (its anchor and the messages since are kept; they are what the next follow-up is rated with).
	const keepTask = newWork && together && !light;
	const next: LightMemory = {
		workLight: followUp || nothingToJudge || separate ? memory.workLight : keepTask ? false : light,
		// A separate task is allowed on its own words but does not take the earlier task's place.
		anchor: newWork && !keepTask && !separate ? kept : memory.anchor,
		// A light rating over the task and the messages since settles them (the task stays the anchor); a heavy one keeps them.
		recent: (newWork && !keepTask && !separate) || (followUp && light && memory.anchor !== "") ? [] : whole,
	};
	// A non-light rating that is really "light on its own words" must not allow: only a light result is handed back as light.
	const out = light ? decision : decision !== null && isLightDecision(decision) ? null : decision;
	// A message that was kept with the task before it (still heavy), or a separate one that was refused, did not start a task.
	return { decision: out, next, newTask: newWork && !keepTask && (!separate || light) };
}

/** True only when Jev clearly says the message is a separate task from the earlier ones; false for anything else. */
async function statesSeparate(deps: LightDeps, anchor: string, earlier: readonly string[], message: string, timeoutMs: number): Promise<boolean> {
	if (anchor === "" && earlier.length === 0) return false;
	// The task's first message stays whole; the budget that is left goes to the newest of the messages since.
	const room = Math.max(0, LIGHT_STATE_CHARS - message.length - anchor.length - 80);
	const context = [anchor, room > 0 ? earlier.join("\n---\n").slice(-room) : ""].filter((x) => x !== "").join("\n---\n");
	const text = `Earlier messages:\n${context}\n\nNew message:\n${message}`;
	try {
		const res = await deps.ask({ state: { text }, questions: SEPARATE_QUESTION }, timeoutMs);
		const p = probability(res, "separate");
		return p !== undefined && p >= SEPARATE_MIN;
	} catch {
		return false;
	}
}
