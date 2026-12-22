/**
 * Memory auto-tidy (design 2026-10-27, section 2).
 *
 * Runs after Reflection when a gate fires: a tool-less child proposes
 * cleanup (rule merges, note archives), the parent validates the proposals
 * against hard limits, and applies them as one revertible git commit.
 * Notes are never deleted, only archived. All store/child access goes
 * through TidyDeps so createTidier has no runtime imports.
 */
import * as crypto from "node:crypto";
import { tokenize } from "./bm25.ts";
import type { BatchResult, Hashes, NoteStat, Proposal, Scope } from "./store.ts";
import { NEAR_CAP_BYTES, parseRules, replaceOnce, rulesTextBytes, SCOPE_CAP, serializeRules } from "./store.ts";
import { buildTidyPrompt, TIDY_NO_NOTES, tidyNoteLine } from "./tidy-run.ts";
import { capNotifyText, logSafeText } from "./child-text.ts";

/** One note as described to the tidy child; body only for mechanically chosen candidates. */
export interface TidyNoteInput {
	scope: Scope;
	name: string;
	description: string;
	bytes: number;
	ageDays: number;
	recallCount: number;
	daysSinceRecall: number | null;
	retention: number;
	body?: string;
}

export interface TidyConfig {
	enabled: boolean;
	cooldownHours: number;
	maxArchivePerRun: number;
	maxRuleRemovalRatio: number;
}

/** Forgetting-curve retention: R = exp(-(daysSinceRecall ?? ageDays) / (30 * (1 + recallCount))). */
export function retention(ageDays: number, daysSinceRecall: number | null, recallCount: number): number {
	return Math.exp(-(daysSinceRecall ?? ageDays) / (30 * (1 + recallCount)));
}

/**
 * Parses recall-log.jsonl lines ({t, note, p}): counts entries with p >= 0.7,
 * keyed by the log's note value ("global/notes/x.md" form). Skips broken lines.
 */
export function parseRecallLog(text: string): Map<string, { count: number; lastMs: number }> {
	const out = new Map<string, { count: number; lastMs: number }>();
	for (const line of text.split("\n")) {
		if (!line.trim()) continue;
		let e: unknown;
		try {
			e = JSON.parse(line);
		} catch {
			continue;
		}
		if (typeof e !== "object" || e === null) continue;
		const { note, p, t } = e as Record<string, unknown>;
		if (typeof note !== "string" || !note) continue;
		if (typeof p !== "number" || p < 0.7) continue;
		const ms = typeof t === "string" ? Date.parse(t) : NaN;
		const lastMs = Number.isNaN(ms) ? 0 : ms;
		const prev = out.get(note);
		if (prev) {
			prev.count += 1;
			if (lastMs > prev.lastMs) prev.lastMs = lastMs;
		} else {
			out.set(note, { count: 1, lastMs });
		}
	}
	return out;
}

export { NEAR_CAP_BYTES };
const WEEK_TIDY_RULES_BYTES = Math.floor(SCOPE_CAP / 2);
const DAY_MS = 86400000;
const MAX_PROPOSALS = 12;

/**
 * Gate: any scope's rules over 12800 bytes, any scope's note count over 30,
 * or 7 days since the last tidy with (total notes over 15 or any scope's
 * rules over 8000 bytes) — plus the cooldown between automatic runs.
 */
export function shouldRunTidy(
	input: { rulesBytes: number[]; noteCounts: number[]; totalNotes: number; lastTidyMs: number | null; nowMs: number },
	cfg: TidyConfig,
): boolean {
	if (!cfg.enabled) return false;
	const cooldownOk = input.lastTidyMs === null || input.nowMs - input.lastTidyMs >= cfg.cooldownHours * 3600000;
	if (!cooldownOk) return false;
	if (input.rulesBytes.some((b) => b > NEAR_CAP_BYTES)) return true;
	if (input.noteCounts.some((n) => n > 30)) return true;
	const weekPassed = input.lastTidyMs === null || input.nowMs - input.lastTidyMs >= 7 * DAY_MS;
	if (weekPassed && (input.totalNotes > 15 || input.rulesBytes.some((b) => b > WEEK_TIDY_RULES_BYTES))) return true;
	return false;
}

export type TidyValidation = { ok: true } | { ok: false; error: string };

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

const stripBullet = (line: string) => line.replace(/^\s*[-*]\s+/, "").trim();

function parseRulesTarget(target: string): "all" | "coding" | "review" | undefined {
	const m = target.match(/^rules:(all|coding|review)$/);
	return m ? (m[1] as "all" | "coding" | "review") : undefined;
}

function isArchiveAction(action: Proposal["action"]): boolean {
	return (action as string) === "archive";
}

/**
 * Parent-side checks on top of the parser (which already rejected note
 * removes and reason-less proposals): archive count cap, per-file rule
 * removal ratio, no rules growth after simulation, total proposal cap.
 * Rules proposals are simulated in memory starting from each scope's raw
 * rules file text, with the store's applyBatch raw-text semantics (add
 * parses and appends items, then re-serializes — which restores a missing
 * frontmatter —; replace splices the raw file text; remove cuts the whole
 * raw lines `old` touches). A replace whose net rule-line delta is
 * negative counts as removal, and the growth check compares raw UTF-8 byte
 * lengths, so prose the parser would ignore still counts against the file.
 * A simulation failure rejects the whole batch.
 */
export function validateTidyProposals(
	proposals: Proposal[],
	before: { rulesTextByScope: Map<Scope, string> },
	cfg: TidyConfig,
): TidyValidation {
	if (proposals.length > MAX_PROPOSALS) {
		return { ok: false, error: `tidy: too many proposals (${proposals.length} > ${MAX_PROPOSALS})` };
	}
	const archives = proposals.filter((p) => isArchiveAction(p.action));
	if (archives.length > cfg.maxArchivePerRun) {
		return { ok: false, error: `tidy: too many archives (${archives.length} > ${cfg.maxArchivePerRun})` };
	}
	// Raw file text per scope, starting from the actual file bytes (not the
	// canonical re-serialization), so frontmatter the file lacks but add
	// would restore counts exactly as the store would write it.
	const sim = new Map<Scope, string>(before.rulesTextByScope);
	for (let i = 0; i < proposals.length; i++) {
		const p = proposals[i];
		const section = parseRulesTarget(p.target);
		if (!section) continue; // notes targets: archive count already checked
		const cur = sim.get(p.scope);
		if (cur === undefined) return { ok: false, error: `tidy: proposal ${i}: no rules for scope ${p.scope}` };
		if (p.action === "add") {
			// Same as the store: parse the current text, append the new items, re-serialize.
			const doc = parseRules(cur);
			const items = (p.text ?? "").split("\n").map(stripBullet).filter((l) => l);
			if (items.length === 0) return { ok: false, error: `tidy: proposal ${i}: nothing to add` };
			doc[section].push(...items);
			sim.set(p.scope, serializeRules(doc));
		} else {
			const old = p.old ?? "";
			if (!old) return { ok: false, error: `tidy: proposal ${i}: needs "old"` };
			const found = countOccurrences(cur, old);
			if (found !== 1) {
				// Both counts go into the message, the only trace of a rejected batch (the log keeps no `old`):
				// 0 now but 1 before means an earlier proposal of this batch already rewrote that text.
				const orig = before.rulesTextByScope.get(p.scope);
				const beforeBatch = orig === undefined ? found : countOccurrences(orig, old);
				return { ok: false, error: `tidy: proposal ${i}: "old" must occur exactly once (found ${found}, ${beforeBatch} before this batch)` };
			}
			if (p.action === "replace") {
				if (!p.text) return { ok: false, error: `tidy: proposal ${i}: replace needs "text"` };
				// Same as the store: splice the raw file text (no re-parse), so
				// non-bullet prose the parser would ignore still lands in the file.
				sim.set(p.scope, replaceOnce(cur, old, p.text));
			} else {
				// remove deletes whole rules lines; only "- " item lines may be removed.
				const at = cur.indexOf(old);
				const from = cur.lastIndexOf("\n", at - 1) + 1;
				const endNl = cur.indexOf("\n", at + old.length);
				const to = endNl < 0 ? cur.length : endNl + 1;
				const cut = cur.slice(from, to);
				if (!cut.split("\n").filter((l) => l !== "").every((l) => /^\s*-\s/.test(l))) {
					return { ok: false, error: `tidy: proposal ${i}: remove deletes whole rules lines only` };
				}
				sim.set(p.scope, cur.slice(0, from) + cur.slice(to));
			}
		}
	}
	for (const [scope, cur] of sim) {
		const origRaw = before.rulesTextByScope.get(scope);
		if (origRaw === undefined) continue;
		if (proposals.some((p) => p.scope === scope && parseRulesTarget(p.target) !== undefined)) {
			if (Buffer.byteLength(cur, "utf8") > Buffer.byteLength(origRaw, "utf8")) {
				return { ok: false, error: `tidy: rules for ${scope} would grow; tidy must shrink or hold` };
			}
		}
		// Net rule-line decrease from the final string, so a replace that
		// merges N lines into fewer counts its shrinkage as removal.
		const origDoc = parseRules(origRaw);
		const total = origDoc.all.length + origDoc.coding.length + origDoc.review.length;
		const finalDoc = parseRules(cur);
		const removed = total - (finalDoc.all.length + finalDoc.coding.length + finalDoc.review.length);
		if (total > 0 && removed / total > cfg.maxRuleRemovalRatio) {
			return { ok: false, error: `tidy: removes too many ${scope} rules (${removed}/${total})` };
		}
	}
	return { ok: true };
}

/** What createTidier needs; index.ts binds these to the store, the child runner, and the UI. */
export interface TidyDeps {
	/** Memory repo path, for the notify line's `git -C <home> revert HEAD` hint. */
	home: string;
	/** Masking for text sent to the child (redact() shapes and credential assignments). */
	mask(text: string): string;
	readRules(scope: Scope): string;
	statNotes(scope: Scope): NoteStat[];
	readNote(scope: Scope, name: string): string;
	/** Raw recall-log.jsonl text ("" when the log does not exist). */
	readRecallLog(): string;
	/** Runs the child; resolves with its final answer text; rejects on error or timeout; rejects soon after `signal` aborts. */
	run(prompt: string, signal: AbortSignal): Promise<string>;
	parse(text: string): Proposal[];
	relPath(scope: Scope, target: string): string;
	hashes(rels: string[]): Hashes;
	/** One transaction; rejects (writing nothing) on any invalid item or any hash mismatch with `expect`. */
	applyBatch(items: Proposal[], expect: Hashes, message: string): Promise<BatchResult>;
	/** Full HEAD commit before a run, when bound: a run whose commit comes back equal changed nothing. */
	headCommit?: () => string;
	/** One display line for the user (no model turn). */
	notify(line: string): void;
	readLastTidy(): number | null;
	/** 0 clears the stamp: readLastTidy then returns null. */
	writeLastTidy(nowMs: number): void;
	/** Appends one JSON line to the tidy log. */
	appendLog(line: string): void;
}

export interface TidierOpts {
	config: TidyConfig;
	maxInputBytes?: number;
	now?: () => number;
}

/** Set when a rules write hit the store's cap: a run started for it aims at NEAR_CAP_BYTES. */
export interface TidyCapGoal {
	scope: Scope;
	bytes: number;
}

export interface Tidier {
	maybeRun(trigger: string): Promise<void>;
	runNow(): Promise<void>;
	/** A run for a cap-rejected write: same as runNow, but the child is told the target length and the failure is reported back. */
	runForCap(goal: TidyCapGoal): Promise<{ error?: string }>;
	shutdown(): void;
	/** True for the whole execute span (model run through apply), not just the model call. */
	readonly running: boolean;
	/** Resolves at once when idle; otherwise when the current run finishes. */
	whenIdle(): Promise<void>;
}

const DEFAULT_MAX_INPUT_BYTES = 65536;
const RETRY_SUFFIX = "\n\nYour previous answer was not valid JSON. Output ONLY a JSON array of proposals, nothing else.";
function buildLimitSuffix(archives: number, total: number, maxArchivePerRun: number, maxProposals: number): string {
	return `\n\nYour previous answer had ${archives} archive proposals and ${total} proposals; the limits are ${maxArchivePerRun} archives and ${maxProposals} proposals. Output ONLY a JSON array within these limits.`;
}
const LARGE_NOTE_BYTES = 3072;
const CANDIDATE_BODY_PREVIEW_BYTES = 1024;

/**
 * Masked preview of a candidate body: masking runs on the FULL raw body
 * first, then the masked text is cut on codepoint boundaries to at most
 * CANDIDATE_BODY_PREVIEW_BYTES UTF-8 bytes, so a secret straddling the cut
 * is already masked whole and never leaks a fragment.
 */
function candidateBodyPreview(rawBody: string, mask: (text: string) => string): string {
	const masked = mask(rawBody);
	let used = 0;
	let out = "";
	for (const ch of masked) {
		const b = Buffer.byteLength(ch, "utf8");
		if (used + b > CANDIDATE_BODY_PREVIEW_BYTES) break;
		used += b;
		out += ch;
	}
	return `${out}\n…[truncated]`;
}
const STALE_RETENTION = 0.2;
const STALE_AGE_DAYS = 90;
const JACCARD_THRESHOLD = 0.5;
const SLICE_MS = 20;

/**
 * Tidy and wiki ingest run on the lead's event loop while it may stream an
 * answer. Their long loops await the returned function between steps; it
 * yields one turn (setImmediate) once the current slice has run SLICE_MS, so
 * a slice stays near SLICE_MS plus one step.
 */
export function createPause(): () => Promise<void> | undefined {
	let start = performance.now();
	return () => {
		if (performance.now() - start < SLICE_MS) return undefined;
		return new Promise<void>((resolve) =>
			setImmediate(() => {
				start = performance.now();
				resolve();
			}),
		);
	};
}

function jaccard(sa: ReadonlySet<string>, sb: ReadonlySet<string>): number {
	if (sa.size === 0 && sb.size === 0) return 0;
	let inter = 0;
	for (const t of sa) if (sb.has(t)) inter++;
	return inter / (sa.size + sb.size - inter);
}

const DATE_RE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const DEADLINE_RE = /(까지|만료|기한|\buntil\b|\bby\b|\bdeadline\b|\bexpires?\b)/gi;

/**
 * A past-deadline candidate only when the description ties a date to a
 * deadline expression (keyword ending or starting within 6 chars of the
 * date, e.g. "2026-11-20까지" or "until 2026-11-20") and every such date
 * has passed. A date in the file name is a writing date, never a deadline.
 */
function isPastDeadline(_name: string, description: string, nowMs: number): boolean {
	const keywords = [...description.matchAll(DEADLINE_RE)].map((m) => ({ start: m.index, end: m.index + m[0].length }));
	if (keywords.length === 0) return false;
	const dates: number[] = [];
	for (const m of description.matchAll(DATE_RE)) {
		const year = Number(m[1]);
		const month = Number(m[2]);
		const day = Number(m[3]);
		const ts = Date.UTC(year, month - 1, day);
		const d = new Date(ts);
		if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) continue;
		const start = m.index;
		const end = start + m[0].length;
		const near = keywords.some((k) => (k.end <= start && start - k.end <= 6) || (k.start >= end && k.start - end <= 6));
		if (near) dates.push(ts);
	}
	if (dates.length === 0) return false;
	return dates.every((d) => d < nowMs);
}

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

interface CandNote {
	scope: Scope;
	stat: NoteStat;
	ageDays: number;
	recallCount: number;
	daysSinceRecall: number | null;
	retention: number;
}

export function createTidier(deps: TidyDeps, opts: TidierOpts): Tidier {
	const maxBytes = opts.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
	// The parse-failure and limit retries re-send the prompt with a suffix, so
	// the initial prompt is built against the budget minus the longer suffix
	// (limit-suffix numbers counted at up to 3 digits each): every model call
	// then stays within maxBytes.
	const retrySuffixBytes = Math.max(
		Buffer.byteLength(RETRY_SUFFIX, "utf8"),
		Buffer.byteLength(buildLimitSuffix(999, 999, 999, 999), "utf8"),
	);
	const effectiveMax = maxBytes - retrySuffixBytes;
	const now = opts.now ?? Date.now;
	let isRunning = false;
	let shut = false;
	let controller: AbortController | null = null;
	let waiters: Array<() => void> = [];
	/** Last failure message of this run, for runForCap's caller (execute itself swallows failures). */
	let lastError: string | undefined;
	// An automatic run can fail the same way on every trigger; the same line is
	// only shown once until a run succeeds.
	let lastFailureLine: string | undefined;

	async function collectInputs(
		nowMs: number,
		pause: () => Promise<void> | undefined,
	): Promise<{ inputs: TidyNoteInput[]; rules: { scope: string; text: string }[]; candidates: Set<string>; candidateReasons: Map<string, Set<string>> }> {
		const globalRules = deps.readRules("global");
		const projectRules = deps.readRules("project");
		const recall = parseRecallLog(deps.readRecallLog());
		const stats: { scope: Scope; stat: NoteStat }[] = [
			...deps.statNotes("global").map((stat) => ({ scope: "global" as Scope, stat })),
			...deps.statNotes("project").map((stat) => ({ scope: "project" as Scope, stat })),
		];
		const cands: CandNote[] = stats.map(({ scope, stat }) => {
			const ageDays = Math.max(0, Math.floor((nowMs - stat.mtimeMs) / DAY_MS));
			const r = recall.get(`${scope}/notes/${stat.name}`);
			const daysSinceRecall = r && r.lastMs > 0 ? Math.max(0, Math.floor((nowMs - r.lastMs) / DAY_MS)) : null;
			const recallCount = r?.count ?? 0;
			return { scope, stat, ageDays, recallCount, daysSinceRecall, retention: retention(ageDays, daysSinceRecall, recallCount) };
		});
		// Bodies only for mechanically chosen candidates.
		const bodies = new Map<string, string>();
		const hashes = new Map<string, string[]>();
		for (const c of cands) {
			await pause();
			let body: string | undefined;
			try {
				body = deps.readNote(c.scope, c.stat.name);
			} catch {
				continue; // unreadable note: listed without a body
			}
			bodies.set(`${c.scope}/notes/${c.stat.name}`, body);
			const h = crypto.createHash("sha256").update(body).digest("hex");
			const list = hashes.get(h) ?? [];
			list.push(`${c.scope}/notes/${c.stat.name}`);
			hashes.set(h, list);
		}
		const dupes = new Set<string>();
		for (const list of hashes.values()) {
			if (list.length > 1) for (const k of list) dupes.add(k);
		}
		const wantBody = new Set<string>();
		const candidateReasons = new Map<string, Set<string>>();
		const addCandidate = (key: string, reason: string) => {
			wantBody.add(key);
			const rs = candidateReasons.get(key) ?? new Set<string>();
			rs.add(reason);
			candidateReasons.set(key, rs);
		};
		for (const key of dupes) addCandidate(key, "dupe");
		// Each description is tokenized once: the pair loop below is quadratic.
		const tokenSets = cands.map((c) => new Set(tokenize(c.stat.description)));
		for (let i = 0; i < cands.length; i++) {
			await pause();
			for (let j = i + 1; j < cands.length; j++) {
				const sa = tokenSets[i];
				const sb = tokenSets[j];
				// Jaccard is at most min/max of the set sizes, so such a pair cannot reach the threshold.
				if (Math.min(sa.size, sb.size) < JACCARD_THRESHOLD * Math.max(sa.size, sb.size)) continue;
				const a = cands[i];
				const b = cands[j];
				if (jaccard(sa, sb) >= JACCARD_THRESHOLD) {
					addCandidate(`${a.scope}/notes/${a.stat.name}`, "dupe");
					addCandidate(`${b.scope}/notes/${b.stat.name}`, "dupe");
				}
			}
		}
		for (const c of cands) {
			const key = `${c.scope}/notes/${c.stat.name}`;
			if (c.stat.bytes > LARGE_NOTE_BYTES) addCandidate(key, "large");
			if (c.retention < STALE_RETENTION && c.ageDays > STALE_AGE_DAYS) addCandidate(key, "stale");
			if (isPastDeadline(c.stat.name, c.stat.description, nowMs)) addCandidate(key, "deadline");
		}
		// Oldest bodies are cut first when the candidate bodies exceed the budget.
		const withBody = cands.filter((c) => wantBody.has(`${c.scope}/notes/${c.stat.name}`) && bodies.has(`${c.scope}/notes/${c.stat.name}`));
		withBody.sort((a, b) => b.ageDays - a.ageDays);
		let bodyBytes = 0;
		const kept = new Set<string>();
		for (const c of [...withBody].reverse()) {
			const key = `${c.scope}/notes/${c.stat.name}`;
			const b = Buffer.byteLength(bodies.get(key) ?? "", "utf8");
			if (bodyBytes + b > maxBytes) continue;
			bodyBytes += b;
			kept.add(key);
		}
		const inputs: TidyNoteInput[] = cands.map((c) => {
			const key = `${c.scope}/notes/${c.stat.name}`;
			const input: TidyNoteInput = {
				scope: c.scope,
				name: c.stat.name,
				description: c.stat.description,
				bytes: c.stat.bytes,
				ageDays: c.ageDays,
				recallCount: c.recallCount,
				daysSinceRecall: c.daysSinceRecall,
				retention: c.retention,
			};
			if (kept.has(key)) input.body = bodies.get(key);
			return input;
		});
		return { inputs, rules: [{ scope: "global", text: globalRules }, { scope: "project", text: projectRules }], candidates: wantBody, candidateReasons };
	}

	async function execute(trigger: string, isManual: boolean, capGoal?: TidyCapGoal): Promise<void> {
		lastError = undefined;
		if (shut || isRunning) {
			if (isManual) deps.notify("memory tidy: already running");
			return;
		}
		const nowMs = now();
		if (!isManual) {
			let gate: boolean;
			try {
				const rulesBytes = [rulesTextBytes(deps.readRules("global")), rulesTextBytes(deps.readRules("project"))];
				const globalNotes = deps.statNotes("global").length;
				const projectNotes = deps.statNotes("project").length;
				gate = shouldRunTidy(
					{
						rulesBytes,
						noteCounts: [globalNotes, projectNotes],
						totalNotes: globalNotes + projectNotes,
						lastTidyMs: deps.readLastTidy(),
						nowMs,
					},
					opts.config,
				);
			} catch (e: unknown) {
				if (!shut) {
					lastError = errorMessage(e);
					const line = `memory tidy failed: ${capNotifyText(errorMessage(e))}`;
					if (isManual || line !== lastFailureLine) deps.notify(line);
					lastFailureLine = line;
					try {
						deps.appendLog(
							JSON.stringify({ t: new Date(nowMs).toISOString(), trigger, proposals: [], applied: 0, error: logSafeText(deps.mask(errorMessage(e))) }),
						);
					} catch {
						/* logging is best-effort */
					}
				}
				return;
			}
			if (!gate) return;
		}
		isRunning = true;
		const ac = new AbortController();
		controller = ac;
		const signal = ac.signal;
		const t = new Date(nowMs).toISOString();
		// Mask whole, then flatten and cut: a cut first can drop a key's END marker and leave its body unmatched.
		const logProposals = (proposals: Proposal[]) =>
			proposals.map((p) => {
				const out: Record<string, unknown> = { scope: p.scope, target: p.target, action: p.action };
				if (typeof p.reason === "string") out.reason = logSafeText(deps.mask(p.reason), 200);
				return out;
			});
		// The run is claimed (writeLastTidy) right before the model call, so a
		// second session's gate sees the cooldown while this run waits for its
		// model. The claim stands for every model execution: empty results,
		// model / parse / validation / apply failures, and success. An abort or
		// shutdown records nothing, so finally restores the previous stamp. Gate
		// skips and already-running ignores never reach the model or claim.
		let modelRan = false;
		let droppedCandidates = 0;
		let claim: { previous: number | null } | undefined;
		let recorded = false;
		const recordRun = () => {
			recorded = true;
		};
		try {
			const pause = createPause();
			const { inputs, rules, candidates, candidateReasons } = await collectInputs(nowMs, pause);
			if (signal.aborted || shut) return;
			// The whole prompt (instructions + full rules + note list + bodies)
			// must fit maxBytes: drop non-candidate list entries largest-first,
			// then (with several candidates) shrink oversized candidate bodies
			// to masked previews, then drop bodies largest-first, then
			// candidate entries weakest-reason first.
			// Notes dropped from the list cannot be touched by
			// this run: rels/hashes below are built from the trimmed list, so
			// any proposal naming a dropped note fails the batch's
			// expected-hash check and the whole batch is refused. Rules text
			// is never trimmed; if the prompt still overflows, give up.
			let view = inputs;
			// Only a cap-triggered run carries this goal line; every other prompt stays byte-identical.
			const capLine =
				capGoal === undefined
					? ""
					: `\n\nCAP OVERRIDE: the ${capGoal.scope} rules are ${capGoal.bytes} bytes, over the store limit (the ${capGoal.scope}-rules block above). This run must bring the ${capGoal.scope} rules below ${NEAR_CAP_BYTES} bytes in total: merge overlapping ${capGoal.scope} lines, or move their details into a note and leave a short pointer, until the total is under ${NEAR_CAP_BYTES}. Every limit and ban above still applies. Answer with the JSON array now.`;
			const maskedRules = rules.map((r) => ({ scope: r.scope, text: deps.mask(r.text) }));
			const maskNote = (n: TidyNoteInput): TidyNoteInput => ({
				...n,
				description: deps.mask(n.description),
				body: n.body === undefined ? undefined : deps.mask(n.body),
			});
			const buildPrompt = (ns: TidyNoteInput[]) =>
				`${buildTidyPrompt({
					rules: maskedRules,
					notes: ns.map(maskNote),
					maxArchivePerRun: opts.config.maxArchivePerRun,
					maxProposals: MAX_PROPOSALS,
				})}${capLine}`;
			// The prompt is built once, after trimming. Its size is the empty-list
			// prompt with TIDY_NO_NOTES swapped for the kept lines joined by "\n";
			// lineBytes holds each kept note's masked line size, updated as notes
			// drop or lose their bodies.
			const emptyBytes = Buffer.byteLength(buildPrompt([]), "utf8");
			const listBaseBytes = emptyBytes - Buffer.byteLength(TIDY_NO_NOTES, "utf8");
			const lineBytes = new Map<TidyNoteInput, number>();
			let lineSum = 0;
			const sizeLine = (n: TidyNoteInput) => {
				const b = Buffer.byteLength(tidyNoteLine(maskNote(n)), "utf8");
				lineSum += b - (lineBytes.get(n) ?? 0);
				lineBytes.set(n, b);
			};
			const dropLine = (n: TidyNoteInput) => {
				lineSum -= lineBytes.get(n) ?? 0;
				lineBytes.delete(n);
			};
			for (const n of view) {
				await pause();
				sizeLine(n);
			}
			const overBudget = () =>
				(lineBytes.size === 0 ? emptyBytes : listBaseBytes + lineSum + lineBytes.size - 1) > effectiveMax;
			const keyOf = (n: TidyNoteInput) => `${n.scope}/notes/${n.name}`;
			if (overBudget()) {
				const droppable = view
					.filter((n) => !candidates.has(keyOf(n)))
					.sort((a, b) => b.bytes - a.bytes);
				for (const n of droppable) {
					dropLine(n);
					if (!overBudget()) break;
				}
				view = view.filter((n) => lineBytes.has(n));
			}
			if (overBudget() && candidates.size > 1) {
				const oversized = view
					.filter((n) => candidates.has(keyOf(n)) && n.body !== undefined && Buffer.byteLength(n.body, "utf8") > CANDIDATE_BODY_PREVIEW_BYTES)
					.sort((a, b) => Buffer.byteLength(b.body ?? "", "utf8") - Buffer.byteLength(a.body ?? "", "utf8"));
				for (const n of oversized) {
					if (n.body === undefined) continue;
					n.body = candidateBodyPreview(n.body, deps.mask);
					sizeLine(n);
					if (!overBudget()) break;
				}
			}
			if (overBudget()) {
				const bodied = view
					.filter((n) => n.body !== undefined)
					.sort((a, b) => Buffer.byteLength(b.body ?? "", "utf8") - Buffer.byteLength(a.body ?? "", "utf8"));
				for (const n of bodied) {
					n.body = undefined;
					sizeLine(n);
					if (!overBudget()) break;
				}
			}
			if (overBudget()) {
				// Weakest reason drops first: deadline-only, stale-only, large-only,
				// then multi-reason notes, duplicate/similar last; oldest first per tier.
				const rankOf = (n: TidyNoteInput): number => {
					const rs = candidateReasons.get(keyOf(n));
					if (!rs) return 5;
					if (rs.size === 1) {
						if (rs.has("deadline")) return 0;
						if (rs.has("stale")) return 1;
						if (rs.has("large")) return 2;
						return 4;
					}
					return rs.has("dupe") ? 4 : 3;
				};
				const droppable = view
					.filter((n) => candidates.has(keyOf(n)))
					.sort((a, b) => rankOf(a) - rankOf(b) || b.ageDays - a.ageDays);
				for (const n of droppable) {
					dropLine(n);
					droppedCandidates += 1;
					if (!overBudget()) break;
				}
				view = view.filter((n) => lineBytes.has(n));
			}
			const prompt = buildPrompt(view);
			if (Buffer.byteLength(prompt, "utf8") > maxBytes) {
				throw new Error(`tidy: prompt still over ${maxBytes} bytes after trimming; giving up`);
			}
			const rels: string[] = [
				deps.relPath("global", "rules:all"),
				deps.relPath("project", "rules:all"),
				...view.map((n) => deps.relPath(n.scope, `notes/${n.name}`)),
			];
			const expect: Hashes = deps.hashes(rels);
			// Everything sent to the child is masked; the hashes above stay based on the original file bytes.
			modelRan = true;
			claim = { previous: deps.readLastTidy() };
			deps.writeLastTidy(nowMs);
			let text: string;
			try {
				text = await deps.run(prompt, signal);
			} catch (e: unknown) {
				if (signal.aborted || shut) return;
				throw e;
			}
			if (signal.aborted || shut) return;
			let proposals: Proposal[];
			// One retry per run in total, whichever kind fires first: at most 2 model calls.
			let retryUsed = false;
			try {
				proposals = deps.parse(text);
			} catch (e: unknown) {
				if (signal.aborted || shut) return;
				let retryText: string;
				try {
					const retryPrompt = `${prompt}${RETRY_SUFFIX}`;
					if (Buffer.byteLength(retryPrompt, "utf8") > maxBytes) {
						throw new Error(`tidy: prompt still over ${maxBytes} bytes after trimming; giving up`);
					}
					retryUsed = true;
					retryText = await deps.run(retryPrompt, signal);
				} catch (runErr: unknown) {
					if (signal.aborted || shut) return;
					throw runErr;
				}
				if (signal.aborted || shut) return;
				proposals = deps.parse(retryText);
			}
			if (signal.aborted || shut) return;
			if (!proposals || proposals.length === 0) {
				recordRun();
				lastFailureLine = undefined;
				deps.notify("memory tidy: nothing new");
				deps.appendLog(JSON.stringify({ t, trigger, proposals: [], applied: 0, ...(droppedCandidates > 0 ? { droppedCandidates } : {}) }));
				return;
			}
			const rulesTextByScope = new Map<Scope, string>([
				["global", rules[0].text],
				["project", rules[1].text],
			]);
			let v = validateTidyProposals(proposals, { rulesTextByScope }, opts.config);
			if (!retryUsed && !v.ok) {
				let suffix: string | undefined;
				if (v.error.includes("too many archives") || v.error.includes("too many proposals")) {
					const archives = proposals.filter((p) => isArchiveAction(p.action)).length;
					suffix = buildLimitSuffix(archives, proposals.length, opts.config.maxArchivePerRun, MAX_PROPOSALS);
				} else if (/^tidy: proposal \d+: "old" must occur exactly once \(found \d+, \d+ before this batch\)$/.test(v.error)) {
					suffix = `\n\nYour previous answer failed validation:\n${v.error}\nCopy "old" exactly from the rules block above or drop that proposal. Output ONLY a JSON array of proposals.`;
				}
				const retryPrompt = suffix === undefined ? undefined : `${prompt}${suffix}`;
				if (retryPrompt !== undefined && Buffer.byteLength(retryPrompt, "utf8") <= maxBytes) {
					let retryText: string;
					try {
						retryUsed = true;
						retryText = await deps.run(retryPrompt, signal);
					} catch (runErr: unknown) {
						if (signal.aborted || shut) return;
						throw runErr;
					}
					if (signal.aborted || shut) return;
					proposals = deps.parse(retryText);
					if (signal.aborted || shut) return;
					if (!proposals || proposals.length === 0) {
						recordRun();
						lastFailureLine = undefined;
						deps.notify("memory tidy: nothing new");
						deps.appendLog(JSON.stringify({ t, trigger, proposals: [], applied: 0, ...(droppedCandidates > 0 ? { droppedCandidates } : {}) }));
						return;
					}
					v = validateTidyProposals(proposals, { rulesTextByScope }, opts.config);
				}
			}
			if (!v.ok) {
				if (signal.aborted || shut) return;
				deps.appendLog(
					JSON.stringify({ t, trigger, proposals: logProposals(proposals), applied: 0, ...(droppedCandidates > 0 ? { droppedCandidates } : {}), error: logSafeText(deps.mask(v.error)) }),
				);
				throw new Error(v.error);
			}
			if (signal.aborted || shut) return;
			const headBefore = deps.headCommit?.();
			const applied = await deps.applyBatch(proposals, expect, `tidy: ${proposals.length} changes`);
			if (signal.aborted || shut) return;
			recordRun();
			lastFailureLine = undefined;
			const archived = proposals.filter((p) => isArchiveAction(p.action)).length;
			const ruleChanges = proposals.filter((p) => parseRulesTarget(p.target) !== undefined).length;
			const unchanged = headBefore !== undefined && headBefore !== "" && applied.commit === headBefore;
			deps.notify(
				unchanged
					? `memory tidy: archived ${archived} notes, merged ${ruleChanges} rules (no changes committed)`
					: `memory tidy: archived ${archived} notes, merged ${ruleChanges} rules (undo: git -C ${deps.home} revert HEAD)`,
			);
			deps.appendLog(JSON.stringify({ t, trigger, proposals: logProposals(proposals), applied: applied.files.length, ...(droppedCandidates > 0 ? { droppedCandidates } : {}) }));
		} catch (e: unknown) {
			if (signal.aborted || shut) return;
			if (modelRan) recordRun();
			const msg = errorMessage(e);
			lastError = msg;
			try {
				deps.appendLog(JSON.stringify({ t, trigger, proposals: [], applied: 0, ...(droppedCandidates > 0 ? { droppedCandidates } : {}), error: logSafeText(deps.mask(msg)) }));
			} catch {
				/* logging is best-effort */
			}
			const line = `memory tidy failed: ${capNotifyText(msg)}`;
			if (isManual || line !== lastFailureLine) deps.notify(line);
			lastFailureLine = line;
		} finally {
			if (claim && !recorded) {
				try {
					deps.writeLastTidy(claim.previous ?? 0);
				} catch {
					/* last-run recording is best-effort */
				}
			}
			isRunning = false;
			if (controller === ac) controller = null;
			const done = waiters;
			waiters = [];
			for (const w of done) w();
		}
	}

	return {
		maybeRun(trigger: string): Promise<void> {
			return execute(trigger, false).catch(() => {});
		},
		runNow(): Promise<void> {
			return execute("manual", true).catch(() => {});
		},
		async runForCap(goal: TidyCapGoal): Promise<{ error?: string }> {
			await execute("cap", true, goal).catch(() => {});
			return lastError === undefined ? {} : { error: lastError };
		},
		shutdown(): void {
			shut = true;
			try {
				controller?.abort();
			} catch {
				/* abort must not throw */
			}
		},
		get running(): boolean {
			return isRunning;
		},
		whenIdle(): Promise<void> {
			if (!isRunning) return Promise.resolve();
			return new Promise<void>((resolve) => {
				waiters.push(resolve);
			});
		},
	};
}
