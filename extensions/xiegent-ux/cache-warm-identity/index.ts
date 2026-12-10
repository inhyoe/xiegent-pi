/**
 * xiegent-cache-warm-identity: keeps re-projected session messages the same objects between turns so idle
 * cache warming keeps running (inhyoe/xiegent-pi#131, workaround for earendil-works/pi#10956).
 *
 * After each turn_end pi replaces `agent.state.messages` with `sessionManager.buildSessionProjection().messages`,
 * and the projection builds custom_message, branch_summary and compaction messages as new objects every time.
 * Cache warming (core/sdk.js cacheContextIsCurrent) compares the sent messages with the current array by `===`,
 * so it sees "conversation context changed" and stops. This sub wraps the session manager's
 * `buildSessionProjection` (session_start / turn_start) and hands back the previous message objects of an entry
 * only when its source entry object and its latest context_edit are both unchanged. A new edit, a deletion
 * (replacement null) or an omitted entry (a compaction past index 0) takes pi's fresh result. The returned entry
 * and message arrays are always new arrays.
 *
 * Wrapped managers sit in globalThis[Symbol.for("xiegent.cache-warm-identity.v1")], so a /reload (a second module
 * copy) does not wrap the same instance twice. Never writes to stderr: a missing method is left alone, a failure
 * while reusing returns pi's own projection, and an error from pi's method propagates unchanged.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { taskDepth } from "../../shared/task-env.ts";

type SourceEntry = { id: string; type: string; targetId?: string };
type Projection = { entries: { sourceEntry: SourceEntry; messages: object[] }[]; messages: object[] };
type Manager = { buildSessionProjection?: (...args: unknown[]) => Projection };

const key = Symbol.for("xiegent.cache-warm-identity.v1");
const shared = globalThis as typeof globalThis & { [key]?: WeakSet<Manager> };
const wrapped = shared[key] ??= new WeakSet<Manager>();

function wrap(manager: Manager | undefined) {
	const original = manager?.buildSessionProjection;
	if (!manager || typeof original !== "function" || wrapped.has(manager)) return;
	let previous = new Map<SourceEntry, { edit?: SourceEntry; messages: object[] }>();
	manager.buildSessionProjection = function (...args) {
		const projection = original.apply(this, args);
		try {
			const edits = new Map<string, SourceEntry>();
			for (const { sourceEntry } of projection.entries) {
				if (sourceEntry.type === "context_edit" && sourceEntry.targetId !== undefined) edits.set(sourceEntry.targetId, sourceEntry);
			}
			const next: typeof previous = new Map();
			const entries = projection.entries.map(entry => {
				if (entry.messages.length === 0) return { ...entry, messages: [] };
				const edit = edits.get(entry.sourceEntry.id);
				const cached = previous.get(entry.sourceEntry);
				const messages = cached && cached.edit === edit ? cached.messages : entry.messages;
				next.set(entry.sourceEntry, { edit, messages });
				return { ...entry, messages: messages.slice() };
			});
			const result = { ...projection, entries, messages: entries.flatMap(entry => entry.messages) };
			previous = next;
			return result;
		} catch {
			return projection;
		}
	};
	wrapped.add(manager);
}

export default function cacheWarmIdentity(pi: ExtensionAPI) {
	if (taskDepth(process.env) !== 0) return;
	pi.on("session_start", (_event, ctx) => wrap(ctx.sessionManager));
	pi.on("turn_start", (_event, ctx) => wrap(ctx.sessionManager));
}
