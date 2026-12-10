/**
 * Host-only bindings of agy write conversations (balanced spec 2026-12-06, Requirement 3, W6c-1).
 *
 * A successful agy write round leaves one binding: the conversation id agy reported, the clone it ran in, the host's adopted
 * head (the next round's base), the source top, the role and the agy model, and the spec that ran. The lead keeps it in the
 * memory of this extension instance only: nothing on disk, in a task record or in a prompt adds or changes one, so a
 * restart or /reload loses it and a continuation then fails instead of starting a new conversation. Each continuation
 * recomputes the role, model, source top and scope and must match the binding before anything spawns.
 */
import type { ChildSpec, ChildState } from "./child-run.ts";
import type { AgyWriteTarget } from "./agy-write-task.ts";
import { agyModelName, validAgyConversationId } from "./agy-child.ts";

export interface AgyBinding {
	conversation: string;
	/** The clone's task id: its folder and `refs/xiegent/agy/<id>`. */
	cloneTaskId: string;
	/** The host's last adopted commit (or the round's base when nothing changed): the next round's base. */
	headOid: string;
	/** The source repository's top folder (realpath) the clone was made from. */
	source: string;
	/** The write scope as the host resolved it that round (repo-relative paths): a follow-up must resolve to the same path set. */
	files: readonly string[];
	/** `agent:<role>` of the child. */
	target: string;
	/** The agy model ref that ran (`agy/<name>`). */
	model: string;
	/** The spec of the round, so a follow-up runs with the same role, tools, scope and limits. */
	spec: ChildSpec;
}

export function createAgyBindingStore() {
	const bindings = new Map<string, AgyBinding>();
	const continuations = new WeakMap<ChildState, AgyBinding>();
	const activeWrites = new WeakSet<ChildState>();
	const get = (id: string | undefined) => id ? bindings.get(id) : undefined;
	const isCurrent = (id: string | undefined, binding: AgyBinding) => get(id) === binding;
	return {
		get,
		isCurrent,
		expectContinuation(state: ChildState, binding: AgyBinding) { continuations.set(state, binding); },
		continuationFor(state: ChildState): AgyBinding | "stale" | undefined {
			const expected = continuations.get(state);
			return expected && !isCurrent(state.id, expected) ? "stale" : expected;
		},
		beginWrite(state: ChildState) { activeWrites.add(state); },
		endWrite(state: ChildState) { activeWrites.delete(state); },
		recordResult({ state, spec, target, headOid, retired, signal }: {
			state: ChildState; spec: ChildSpec; target: AgyWriteTarget; headOid: string; retired: boolean; signal?: AbortSignal;
		}) {
			if (retired || !state.id || signal?.aborted || !activeWrites.has(state) || state.status !== "completed") return;
			const b = makeAgyBinding({ conversation: state.agyConversation ?? "", cloneTaskId: target.taskId, headOid, source: target.source, files: target.files, target: spec.target, model: spec.model ?? "", spec });
			if (b && ![...bindings].some(([id, v]) => id !== state.id && v.conversation === b.conversation)) bindings.set(state.id, b);
		},
		boundIds(): Iterable<string> { return bindings.keys(); },
		close(id: string, state?: ChildState) {
			bindings.delete(id);
			if (state) activeWrites.delete(state);
		},
		clear(closed: (id: string) => void) {
			for (const id of bindings.keys()) closed(id);
			bindings.clear();
		},
	};
}

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** A binding from one successful round, or undefined when any part of it is not usable as one. */
export function makeAgyBinding(b: AgyBinding): AgyBinding | undefined {
	if (!validAgyConversationId(b.conversation) || !OID.test(b.headOid) || !b.cloneTaskId || !b.source || !validFiles(b.files) || !b.spec.limitRoute?.role || b.target !== `agent:${b.spec.limitRoute.role}` || b.target !== b.spec.target || b.target === "agent:reviewer" || b.model !== b.spec.model || !agyModelName(b.model)) return undefined;
	return { ...b, files: [...b.files], spec: { ...b.spec } };
}

const validFiles = (files: unknown): files is readonly string[] =>
	Array.isArray(files) && files.length > 0 && files.every((f) => typeof f === "string" && f.length > 0);

/**
 * Why `binding` cannot continue this attempt (role, model, source top or resolved scope differ), or undefined when it can.
 * The scope is compared as resolved now: a path that became a link to another file after the first round resolves to a
 * different scope and is refused before anything spawns.
 */
export function agyBindingMismatch(binding: AgyBinding, spec: ChildSpec, source: string, files: readonly string[]): string | undefined {
	if (spec.target !== binding.target) return `role differs (${spec.target}, bound ${binding.target})`;
	if (spec.model !== binding.model) return "not the bound agy model";
	if (source !== binding.source) return "different repository";
	const previous = new Set(binding.files), current = new Set(files);
	if (files.length !== binding.files.length || current.size !== previous.size || [...current].some((f) => !previous.has(f))) return "write scope differs from bound round";
	return undefined;
}

/**
 * The spec of a follow-up message on a bound agy task: the bound round's spec with the new prompt, on the bound agy model
 * only. A failed continuation is shown as failed; it never moves to another model that has none of the conversation.
 */
export function agyFollowUpSpec(binding: AgyBinding, prompt: string): ChildSpec {
	const lr = binding.spec.limitRoute;
	return {
		...binding.spec,
		prompt,
		ownPrompt: prompt,
		model: binding.model,
		fallback: [],
		routeSimple: undefined,
		...(lr ? { limitRoute: { ...lr, candidates: lr.candidates.filter((c) => c.model === binding.model), fallback: [] } } : {}),
	};
}
