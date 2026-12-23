import type { RankDoc, RankHit } from "./bm25.ts";
import { sanitizeSingleLine, wrapWikiText } from "./wiki.ts";

/** A note or wiki page as Recall sees it: both scopes, read fresh for every query. */
export interface RecallNote {
	scope: "global" | "project";
	/** File name, e.g. "jest-esm.md", or "<folder>/<slug>.md" for wiki pages. */
	name: string;
	description: string;
	/** The note's body without the description line. */
	body: string;
	/** "note" (default when omitted) or "wiki". */
	kind?: "note" | "wiki";
	/** One-line summary for wiki pages, included in BM25 ranking. */
	summary?: string;
	/** For wiki pages: true when trust is external (derived from store, not model fields). */
	external?: boolean;
}

export interface RecallDeps {
	/** May resolve later: a large store is listed a part per event-loop turn. */
	listNotes(): RecallNote[] | Promise<RecallNote[]>;
	/** bm25.ts rank, or rankInSlices for a store whose first ranking takes hundreds of ms. */
	rank(docs: RankDoc[], query: string, k: number): RankHit[] | Promise<RankHit[]>;
	/**
	 * Probability in [0, 1] that the note should change what the agent does next in `context`.
	 * undefined means the judge failed (no key, timeout, error, aborted, bad value).
	 * The recaller treats a throw, NaN, or a value outside [0, 1] as a failure too.
	 */
	judge(note: RecallNote, context: string, signal: AbortSignal): Promise<number | undefined>;
	/** Called once per query that produced at least one line. Each line: `recalled memory: <description> (<scope>/notes/<name>)`. */
	notify(lines: string[]): void;
	/**
	 * Secret mask. The recaller applies it to the whole tool input (path, or the full bash command) before it keeps
	 * the first line: a cut first can drop a key's END marker and leave the key body unmatched.
	 */
	mask(text: string): string;
	/** Milliseconds; injected for tests. */
	now(): number;
}

export interface RecallOptions {
	/** Announce when p >= threshold. */
	threshold: number;
	/** Notes ranked per query. Default 3. */
	topK?: number;
	/** Lines per query. Default 2. */
	perQuery?: number;
	/** Lines per window. Default 4. */
	perWindow?: number;
	/** Default 600_000 (10 minutes). */
	windowMs?: number;
	/** Tool-call queries closer together than this are ignored. Default 10_000. */
	toolThrottleMs?: number;
	/** Consecutive judge failures that turn Recall off. Default 3. */
	maxFailures?: number;
}

export interface Recaller {
	/**
	 * Query with the user prompt. Resolves when this query's judging ends. Never throws.
	 * Every call starts a new request: a request gets at most one injection (from this prompt query or from a tool call).
	 * The request and the context are taken before the first await; the throttle is checked on the later event-loop
	 * turn where listing and ranking start, so the hook that calls this without awaiting returns at once.
	 */
	onPrompt(prompt: string): Promise<void>;
	/**
	 * Query with the lead's tool call; only edit, write, and bash count. Resolves when judging ends. Never throws.
	 * Once this request has injected, tool calls are skipped. A recaller that never received onPrompt (an Orca worker
	 * only gets tool calls) has no request boundary and is limited by the throttle and the announced set alone.
	 */
	onToolCall(toolName: string, input: unknown): Promise<void>;
	/** Aborts judging in flight; nothing is announced afterwards. */
	shutdown(): void;
	readonly disabled: boolean;
}

export function createRecaller(deps: RecallDeps, opts: RecallOptions): Recaller {
	const topK = opts.topK ?? 3;
	const perQuery = opts.perQuery ?? 2;
	const perWindow = opts.perWindow ?? 4;
	const windowMs = opts.windowMs ?? 600_000;
	const toolThrottleMs = opts.toolThrottleMs ?? 10_000;
	const maxFailures = opts.maxFailures ?? 3;
	const threshold = opts.threshold;

	let shut = false;
	let off = false;
	let lastPrompt: string | undefined;
	let recent: string[] = [];
	let lastToolAt = Number.NEGATIVE_INFINITY;
	// A weak word match must not use up a note for the whole session (live: "한" matched an unrelated note),
	// so only announced notes are skipped for good; a "no" is remembered for that query only.
	const announced = new Set<string>();
	const judging = new Set<string>();
	const declined = new Set<string>(); // `${id}\n${query}`
	let failures = 0;
	const inflight = new Set<AbortController>();
	const announcedAt: number[] = [];
	// One injection per user request (2026-12-09: 1,290 injections, 6% opened). A request starts at onPrompt; the cap
	// applies only once onPrompt has been seen, because an Orca worker gets tool calls alone and has no boundary.
	// A late result may still travel via recall-carry, but only spends the originating request's slot.
	let request: { injected: boolean } | undefined;

	function context(): string {
		const promptPart = lastPrompt ?? "(none)";
		const callsPart = recent.length > 0 ? recent.join("\n") : "(none)";
		return `user prompt: ${promptPart}\nrecent calls:\n${callsPart}`;
	}

	function toolQuery(toolName: string, input: unknown): string | undefined {
		if (toolName === "bash") {
			const cmd = (input as { command?: unknown } | null | undefined)?.command;
			if (typeof cmd !== "string") return undefined;
			const first = deps.mask(cmd).split("\n")[0] ?? ""; // mask whole, then cut
			const q = first.trim();
			return q === "" ? undefined : q;
		}
		const p = (input as { path?: unknown } | null | undefined)?.path;
		if (typeof p !== "string") return undefined;
		const q = deps.mask(p).trim();
		return q === "" ? undefined : q;
	}

	// One RankDoc per note id, kept while every field of the note is the same: bm25 keeps each document's tokens on
	// that object, and the docs array stays the same object while no note changed, so its corpus statistics hold too.
	let docById = new Map<string, { note: RecallNote; doc: RankDoc }>();
	let cachedDocs: RankDoc[] = [];

	const sameNote = (a: RecallNote, b: RecallNote): boolean =>
		a.kind === b.kind &&
		a.scope === b.scope &&
		a.name === b.name &&
		a.description === b.description &&
		a.summary === b.summary &&
		Boolean(a.external) === Boolean(b.external) &&
		a.body === b.body;

	function refreshDocs(notes: RecallNote[]): void {
		const next = new Map<string, { note: RecallNote; doc: RankDoc }>();
		const docs: RankDoc[] = [];
		let changed = notes.length !== cachedDocs.length;
		for (const n of notes) {
			const id =
				n.kind === "wiki" ? `${n.scope}/wiki/${n.name.replace(/\.md$/, "")}` : `${n.scope}/notes/${n.name}`;
			const prev = docById.get(id);
			const entry =
				prev && sameNote(prev.note, n)
					? prev
					: {
							note: n,
							doc: {
								id,
								text: n.kind === "wiki" ? `${n.description}\n${n.summary ?? ""}\n${n.body}` : `${n.description}\n${n.body}`,
							},
						};
			if (cachedDocs[docs.length] !== entry.doc) changed = true;
			next.set(id, entry);
			docs.push(entry.doc);
		}
		docById = next;
		if (changed) cachedDocs = docs;
	}

	function windowBudget(now: number): number {
		const cutoff = now - windowMs;
		let inWindow = 0;
		for (const t of announcedAt) {
			if (t > cutoff && t <= now) inWindow += 1;
		}
		return Math.min(perQuery, perWindow - inWindow);
	}

	/** `owner` is the request at call time: a newer prompt during the scan must not take this result's slot. */
	async function runQuery(query: string, ctx: string, owner: { injected: boolean } | undefined): Promise<void> {
		// The scan (listing, tokenizing, ranking) takes tens of ms, hundreds cold, so it starts after the hook returned.
		await new Promise<void>((resolve) => setImmediate(resolve));
		if (shut || windowBudget(deps.now()) <= 0) return;
		let notes: RecallNote[];
		try {
			notes = await deps.listNotes();
		} catch {
			return;
		}
		let hits: { id: string }[];
		// This scan's notes: an older scan whose listing lands while this one ranks replaces docById.
		let byId: Map<string, { note: RecallNote; doc: RankDoc }>;
		try {
			refreshDocs(notes);
			byId = docById;
			hits = await deps.rank(cachedDocs, query, topK);
		} catch {
			return;
		}
		if (shut || !Array.isArray(hits)) return;
		const candidates: { id: string; note: RecallNote }[] = [];
		for (const h of hits) {
			const id = (h as { id?: unknown } | null | undefined)?.id;
			if (typeof id !== "string") continue;
			if (announced.has(id) || judging.has(id) || declined.has(`${id}\n${query}`)) continue;
			const note = byId.get(id)?.note;
			if (!note) continue;
			candidates.push({ id, note });
		}
		if (candidates.length === 0) return;
		for (const c of candidates) judging.add(c.id);
		const ac = new AbortController();
		inflight.add(ac);
		try {
			const outcomes: { valid: boolean; p: number }[] = new Array(candidates.length);
			const pending = candidates.map((c, i) => {
				let pr: Promise<number | undefined>;
				try {
					pr = deps.judge(c.note, ctx, ac.signal);
				} catch {
					pr = Promise.resolve(undefined);
				}
				return Promise.resolve(pr).then(
					(v) => {
						if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1) {
							failures = 0;
							outcomes[i] = { valid: true, p: v };
						} else {
							failures += 1;
							if (failures >= maxFailures) off = true;
							outcomes[i] = { valid: false, p: NaN };
						}
					},
					() => {
						failures += 1;
						if (failures >= maxFailures) off = true;
						outcomes[i] = { valid: false, p: NaN };
					},
				);
			});
			await Promise.all(pending);
			candidates.forEach((c, i) => {
				if (outcomes[i]?.valid && outcomes[i].p < threshold) declined.add(`${c.id}\n${query}`);
			});
			if (shut) return;
			const passing: { id: string; note: RecallNote }[] = [];
			for (let i = 0; i < candidates.length; i++) {
				const o = outcomes[i];
				if (o && o.valid && o.p >= threshold) passing.push(candidates[i]);
			}
			if (passing.length === 0) return;
			const now = deps.now();
			const budget = windowBudget(now); // overlapping queries may have spent the remaining lines
			if (budget <= 0) return;
			const chosen = passing.slice(0, budget);
			if (chosen.length === 0) return;
			// Another query of this request (a prompt and a tool call can overlap) injected while this one was judging:
			// drop this result without announcing, so its notes stay available for the next request.
			if (owner?.injected) return;
			if (owner) owner.injected = true;
			for (const c of chosen) {
				announcedAt.push(now);
				announced.add(c.id);
			}
			const lines = chosen.map((c) => {
				if (c.note.kind === "wiki") {
					const rel = `${c.id}.md`;
					const safeTitle = sanitizeSingleLine(c.note.description);
					return wrapWikiText(`recalled wiki: ${safeTitle} (${rel})`, {
						path: rel,
						external: Boolean(c.note.external),
					});
				}
				return `recalled memory: ${c.note.description} (${c.id})`;
			});
			try {
				deps.notify(lines);
			} catch {
				// swallowed: notify failures are not judge failures
			}
		} finally {
			inflight.delete(ac);
			for (const c of candidates) judging.delete(c.id);
		}
	}

	return {
		async onPrompt(prompt: string): Promise<void> {
			try {
				if (shut || off) return;
				const owner = { injected: false };
				request = owner; // an empty prompt is still a new request
				if (typeof prompt !== "string") return;
				const query = prompt.trim();
				if (query === "") return;
				lastPrompt = query;
				await runQuery(query, context(), owner);
			} catch {
				// never throws
			}
		},
		async onToolCall(toolName: string, input: unknown): Promise<void> {
			try {
				if (shut || off) return;
				if (toolName !== "edit" && toolName !== "write" && toolName !== "bash") return;
				const query = toolQuery(toolName, input);
				if (query === undefined) return;
				const now = deps.now();
				if (now - lastToolAt < toolThrottleMs) return;
				lastToolAt = now;
				recent.push(`${toolName} ${query}`);
				if (recent.length > 5) recent = recent.slice(-5);
				if (request?.injected) return; // this request already injected; `recent` still feeds the next request's context
				await runQuery(query, context(), request);
			} catch {
				// never throws
			}
		},
		shutdown(): void {
			shut = true;
			for (const c of inflight) {
				try {
					c.abort();
				} catch {
					// abort must not throw
				}
			}
		},
		get disabled(): boolean {
			return off;
		},
	};
}
