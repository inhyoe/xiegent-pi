/**
 * Xiegent memory: long-term rules and notes in one git repo, injected into the
 * lead's system prompt and served per role to sub-agents over a globalThis bridge.
 *
 * - Storage and transactions live in store.ts; the secret screen in screen.ts.
 * - The lead's session_start first merges the legacy per-checkout dirs proven to
 *   be this repo (store.ts: migrateProvenLegacyProjects), so the first prompt
 *   already reads their rules and notes; a dirty store or a held lock skips it
 *   silently and the next write does it.
 * - The lead's `<memory>` section (global + project rules, no notes list) is
 *   built on the session's first before_agent_start and reused byte-identically
 *   afterwards, so the prompt cache holds. It is rebuilt only after
 *   session_compact and on `/memory reload`. Unproven legacy project dirs
 *   (never auto-merged, once per session) and unseen failure notices (once per
 *   failure, tracked next to the logs) go out as a returned
 *   `xiegent-memory:notice` message on the first turn, never in that section;
 *   `/memory-merge <dirname>` merges one on request.
 * - `PI_TASK_DEPTH >= 1` (task children, Reflection workers): registers nothing.
 * - `enabled: false`: registers nothing; the bridge answers "" to every role.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { type ColabOnlineBus, loadColabSession, subscribeColabOnline } from "../shared/colab-client.ts";
import { classifyJev } from "../shared/jev-fallback.ts";
import { isOff } from "../shared/flags.ts";
import { compactionHeld } from "../shared/compaction-hold.ts";
import { isOrcaWorker, resetOrcaWorker, syncOrcaWorkerFromPrompt } from "../shared/orca-worker.ts";
import { isChild } from "../shared/task-env.ts";
import { getUiLanguage } from "../shared/ui-language.ts";
import { rankInSlices } from "./bm25.ts";
import { resolveMemoryModelCandidates, runWithModelFallback } from "./model-fallback.ts";
import { CHANGE_FILE, flushMemoryChanges, lastChangeLine, readHead, recordBatch, takeMemoryNotice } from "./change-notice.ts";
import {
	appendConsentLog,
	consentLine,
	consentNotify,
	createConsentReviewer,
	genuineFromInput,
	recordGenuine,
	resetConsentSession,
	TOOL_MARKER_SENTENCE,
	type ConsentReviewerHandle,
} from "./consent.ts";
import {
	FAILURE_NOTICE_SEEN_FILE,
	recordSeenFailureKeys,
	unseenFailureEntries,
} from "./failure-notice.ts";
import { type Append, handleEffectiveness, recordDeferral } from "./effectiveness.ts";
import { createRecaller, type RecallNote } from "./recall.ts";
import { clearRecall, latestRecallUnrecorded, queueRecall, showRecall } from "./recall-carry.ts";
import { buildReflectionPrompt, parseProposals, runReflection } from "./reflect-run.ts";
import { createReflector, REFLECTION_DIAGNOSTIC_LOG, toConversation } from "./reflect.ts";
import { createIngester, type Ingester } from "./ingest.ts";
import { buildIngestPrompt, parseIngestProposals, runIngest } from "./ingest-run.ts";
import { createTidier, type TidyCapGoal, type TidyConfig, type Tidier } from "./tidy.ts";
import { parseTidyProposals, runTidyModel } from "./tidy-run.ts";
import {
	clearColabProposals,
	type ColabBatchClient,
	defaultProposalsFile,
	defaultSeenFile,
	classifyDuplicateGroups,
	formatColabProposals,
	proposalKeys,
	readColabProposals,
	readSeenKeys,
	recordSeenKeys,
	runDailyColabBatch,
} from "./colab-batch.ts";
import { maskMemory } from "./screen.ts";
import { registerWorklogHook } from "./worklog.ts";
import { type CsearchRunner, runCsearchSessionIndex, searchSessionsHybrid } from "./session-search.ts";
import {
	appendWorklog,
	applyBatch,
	applyWikiBatch,
	applyWrite,
	commitRawFailed,
	PROTECTED_RULES_LINE,
	WORKLOG_TARGET_ERROR,
	createNoteBodyCache,
	fileHashes,
	headCommit,
	listNotes,
	listPendingRaw,
	listWikiIndexLines,
	listWikiPages,
	memoryForRole,
	memoryHome,
	mergeLegacyProjectByName,
	migrateProvenLegacyProjects,
	notesDir,
	parseRules,
	parseTarget,
	projectId,
	projectIdentityAsync,
	type ProjectIdentity,
	readNote,
	readRawFile,
	readRules,
	readWikiFile,
	readWikiLog,
	readWorklog,
	recentCommits,
	relPath,
	rulesTextBytes,
	scopeDir,
	searchNotes,
	searchWikiAndRaw,
	statNotes,
	unmergedLegacyNotice,
	waitForMemoryWrites,
	type Action,
	type BatchResult,
	isCapError,
	type ConsentReviewer,
	type Hashes,
	type RoleSections,
	type Scope,
	type SearchHit,
	type WikiSearchHit,
	type WriteRequest,
	type WriteResult,
} from "./store.ts";
import {
	buildUnseenRawFailedNotice,
	recordWikiNoticeSeen,
	WIKI_NOTICE_SEEN_FILE,
	wrapWikiText,
} from "./wiki.ts";

/** One ordinary word matches hundreds of notes, and one unbounded answer (709,749 characters) cost $2.45 to read. */
const SEARCH_MAX_CHARS = 12_000;
/** Full entries stop here, so names of the other hits still fit. */
const SEARCH_FULL_CHARS = 8_000;
/** Room for the two closing lines of a shortened answer. */
const SEARCH_CLOSING_CHARS = 400;

/** `- <scope> <target>`, the two arguments `read` takes, or undefined when the file name is no valid target. */
function searchHitName(scope: Scope, target: string): string | undefined {
	try {
		parseTarget(target);
		return `- ${scope} ${target}`;
	} catch {
		return undefined;
	}
}

/** The search answer: every hit in full when they fit, else the best hits in full, then names, then a count. */
function formatSearchHits(query: string, noteHits: SearchHit[], wikiHits: WikiSearchHit[]): string {
	const q = query.toLowerCase();
	const inHead = (...fields: string[]) => fields.some((f) => f.toLowerCase().includes(q));
	const hits = [
		...noteHits.map((h) => ({
			full: `- ${h.scope}/${h.name} — ${h.description}\n  ${h.excerpt}`,
			name: searchHitName(h.scope, `notes/${h.name}`),
			head: inHead(h.name, h.description),
		})),
		...wikiHits.map((h) => ({
			full: wrapWikiText(`- ${h.relPath} — ${h.title}\n  ${h.excerpt}`, {
				path: h.relPath,
				external: h.external,
			}),
			name: searchHitName(h.scope, h.relPath.replace(/^(?:global|projects\/[^/]+)\//, "")),
			head: inHead(path.basename(h.relPath), h.title, h.summary),
		})),
	];
	if (hits.length === 0) return "No matching notes.";
	const whole = hits.map((h) => h.full).join("\n");
	if (whole.length <= SEARCH_FULL_CHARS) return whole;

	const lines: string[] = [];
	const rest: typeof hits = [];
	let used = 0;
	let open = true;
	for (const h of [...hits.filter((h) => h.head), ...hits.filter((h) => !h.head)]) {
		const size = h.full.length + 1;
		// An entry too long for any answer gives way to the next ones; otherwise the first that does not fit ends the
		// full part, so a later hit is never shown in more detail than a better one.
		if (size <= SEARCH_FULL_CHARS && used + size > SEARCH_FULL_CHARS) open = false;
		if (open && size <= SEARCH_FULL_CHARS) {
			lines.push(h.full);
			used += size;
		} else {
			rest.push(h);
		}
	}
	const full = lines.length;
	for (const { name } of rest) {
		if (name === undefined) continue;
		if (used + name.length + 1 > SEARCH_MAX_CHARS - SEARCH_CLOSING_CHARS) break;
		lines.push(name);
		used += name.length + 1;
	}
	const named = lines.length - full;
	const unlisted = hits.length - lines.length;
	if (unlisted > 0) lines.push(`- and ${unlisted} more, not listed`);
	lines.push(
		`[Search shortened — total hits: ${hits.length}; in full: ${full}; by name only: ${named}. To narrow it, search for a rarer word or set scope to global or project.]`,
	);
	return lines.join("\n");
}

/** Writes one reviewer's collected judgment lines next to the repo. Never throws. */
function flushConsentLogs(home: string, reviewer: ConsentReviewerHandle): void {
	for (const entry of reviewer.drainLogs()) appendConsentLog(home, entry);
}

/**
 * Evidence records only in the interactive TUI (ctx.mode "tui"): a print,
 * json, or rpc child can mint source:"interactive" input, so any other —
 * or missing — mode records nothing.
 */
function isTuiMode(ctx: unknown): boolean {
	return (ctx as { mode?: unknown } | null | undefined)?.mode === "tui";
}

/**
 * The automatic paths' store entry (Reflection, tidy): applyBatch, but a batch
 * that would remove or change a rules line marked 사용자 지시 / 사용자 결정 is
 * refused whole. The lead's memory tool keeps using applyBatch directly, so a
 * change the user asked for still lands. Unless XIEGENT_MEMORY_CONSENT=off,
 * new/changed marker items also go through the consent reviewer; a caller
 * may pass its own `consent` instead.
 */
export async function autoApplyBatch(
	home: string,
	reqs: WriteRequest[],
	opts?: {
		expect?: Hashes;
		message?: string;
		lockWaitMs?: number;
		consent?: ConsentReviewer;
		onDowngrade?: (n: number) => void;
	},
): Promise<BatchResult> {
	let consent: ConsentReviewer | undefined;
	let created: ConsentReviewerHandle | undefined;
	let wrappedDowngrades = 0;
	if (!isOff("XIEGENT_MEMORY_CONSENT")) {
		if (opts?.consent) {
			const inner = opts.consent;
			consent = (item: string) => {
				const r = inner(item);
				if (r !== undefined && r !== item) wrappedDowngrades += 1;
				return r;
			};
		} else {
			created = createConsentReviewer();
			consent = created.review;
		}
	}
	try {
		const res = await applyBatch(home, reqs, {
			expect: opts?.expect,
			message: opts?.message,
			lockWaitMs: opts?.lockWaitMs,
			protectRules: PROTECTED_RULES_LINE,
			consent,
		});
		const n = created ? created.downgradeCount() : wrappedDowngrades;
		if (n >= 1) {
			try {
				opts?.onDowngrade?.(n);
			} catch {
				/* a notify must not fail a committed write */
			}
		}
		return res;
	} finally {
		if (created) flushConsentLogs(home, created);
	}
}

const BRIDGE_KEY = Symbol.for("xiegent.memory");
const CONFIG_NAME = "xiegent-memory.json";
const FRONT_MATTER = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/;
const RECALL_TIMEOUT_MS = 3000;
const RECALL_CONTEXT_CHARS = 4000;
const RECALL_NOTE_CHARS = 2000;
const RECALL_QUESTION = "Does the memory give a specific rule, warning, or fact that should change what the agent does next in this context?";
const RECALL_LOG = "recall-log.jsonl"; // next to the memory repo, never inside it (the repo must stay clean)
const RECALL_LOG_MAX_BYTES = 1_000_000;
const TIDY_LOG = "tidy-log.jsonl"; // same directory as the recall log, never inside the repo (the repo must stay clean)
const REFLECTION_LOG = "reflection-log.jsonl"; // same directory as the tidy log, never inside the repo
const WIKI_LOG = "wiki-log.jsonl"; // same directory as reflection-log.jsonl, never inside the repo
/** Reflection and tidy model when xiegent-memory.json names none: the cheap tier (C3) of the role mapping, as config/xiegent-memory.json ships. */
const DEFAULT_REFLECTION_MODEL = "commandcode/deepseek/deepseek-v4.1-flash-fast";
const LAST_TIDY_FILE = "xiegent-memory.last-tidy"; // inside <home>/.git, next to the lock file
/** Shortest gap between two cap-triggered tidies started by Reflection (the scheduled tidy keeps its own cooldown). */
const REFLECT_CAP_TIDY_GAP_MS = 3_600_000;
/** One line per tidy run for the tidy log. Never throws. */
function appendLogLine(file: string, line: string): void {
	try {
		if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > RECALL_LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
		fs.appendFileSync(file, `${line}\n`, { mode: 0o600 });
	} catch {
		/* logging is best-effort */
	}
}
/** One line per Recall judgment (note id, p, latency; no text), kept for re-tuning the threshold. Never throws. */
function logJudgment(file: string, entry: Record<string, unknown>): void {
	try {
		if ((fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > RECALL_LOG_MAX_BYTES) fs.renameSync(file, `${file}.1`);
		fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	} catch {
		/* logging is best-effort */
	}
}
const SECRET_LIMIT = "Secret screen limit: shapeless secrets (a bare random string with no name) are not caught.";

/** UTF-8 bytes of one scope's rules as the store's checkCap counts them. */
function rulesBytes(home: string, scope: Scope, cwd: string): number {
	return rulesTextBytes(readRules(home, scope, cwd));
}

/**
 * One write attempt with its own consent reviewer: the cap retry must not
 * double-count the rejected first attempt's judgments (the downgrade count,
 * the logs and the CONSENT_MAX_CHECKED budget are all per reviewer). A
 * cap-rejected attempt is not logged: the retry re-judges the same items.
 */
async function writeOnce(home: string, req: WriteRequest): Promise<{ res: WriteResult; downgraded: number }> {
	const reviewer = isOff("XIEGENT_MEMORY_CONSENT") ? undefined : createConsentReviewer();
	const flush = () => {
		if (reviewer) flushConsentLogs(home, reviewer);
	};
	try {
		const res = await applyWrite(home, req, undefined, reviewer?.review);
		flush();
		return { res, downgraded: reviewer?.downgradeCount() ?? 0 };
	} catch (e: unknown) {
		if (!isCapError(e)) flush();
		throw e;
	}
}

/**
 * Runs the memory tool's write once; when the store rejects it for being over
 * the rules cap, tidies that scope once (skipping the gate and cooldown, like
 * /memory tidy) and retries the same write once. Never recurses: a cap error
 * from the retry is reported, not retried. Other failures pass through.
 */
async function writeAfterCapTidy(home: string, req: WriteRequest, tidier: Tidier, waitOther: () => Promise<void>): Promise<{ res: WriteResult; downgraded: number; note?: string }> {
	try {
		return await writeOnce(home, req);
	} catch (e: unknown) {
		const msg = (e as Error).message ?? String(e);
		if (!isCapError(e) || !req.target.startsWith("rules:")) throw e;
		const scope = req.scope;
		const after = () => rulesBytes(home, scope, req.cwd);
		// The tidy aims at the scope's size on disk now, not the rejected write's size.
		const capBytes = after();
		let tidyError: string | undefined;
		// Never a second concurrent writer: wait for a running tidy, and for Reflection, which holds the same hashes.
		await waitOther();
		if (tidier.running) {
			await tidier.whenIdle(); // a tidy is already running: wait for it, never start another one
		} else {
			({ error: tidyError } = await tidier.runForCap({ scope, bytes: capBytes }));
		}
		if (tidyError !== undefined) throw new Error(`${msg}; ${tidyError}`);
		const trimmed = after();
		const stillOver = (m: string) => new Error(`${m}; even after auto-tidy, ${scope} rules are ${after()} bytes`);
		if (trimmed >= capBytes) throw stillOver(msg);
		try {
			const attempt = await writeOnce(home, req);
			// M is the size the tidy left before this save, not including the line being saved.
			return { ...attempt, note: `Auto-tidy trimmed ${scope} rules from ${capBytes} to ${trimmed} bytes before saving.` };
		} catch (e2: unknown) {
			const msg2 = (e2 as Error).message ?? String(e2);
			if (!isCapError(e2)) throw e2;
			throw stillOver(msg2);
		}
	}
}

interface MemoryConfig {
	enabled?: boolean;
	[key: string]: unknown;
}

function loadConfig(): MemoryConfig {
	try {
		return JSON.parse(fs.readFileSync(path.join(getAgentDir(), CONFIG_NAME), "utf8")) as MemoryConfig;
	} catch {
		return { enabled: true };
	}
}

const bullet = (item: string) => (item.startsWith("- ") ? item : `- ${item}`);

/**
 * HEAD of the repo whose `.git` is directly in `home`, read with fs: a git spawn costs 0.1-1.6 s on Windows, and
 * this runs at every lead and child start. Follows a `.git` file (a worktree) and its commondir, a symbolic HEAD
 * through the loose ref or packed-refs, and a detached HEAD. "" when none resolves (no repo, unborn branch).
 */
function readHeadSha(home: string): string {
	const sha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
	const read = (file: string): string | undefined => {
		try {
			return fs.readFileSync(file, "utf8").trim();
		} catch {
			return undefined;
		}
	};
	let gitDir = path.join(home, ".git");
	const link = /^gitdir:\s*(.+)$/.exec(read(gitDir) ?? "")?.[1];
	if (link) gitDir = path.resolve(home, link);
	const commonLink = read(path.join(gitDir, "commondir"));
	const commonDir = commonLink ? path.resolve(gitDir, commonLink) : gitDir;
	const head = read(path.join(gitDir, "HEAD")) ?? "";
	const ref = /^ref:\s*(\S+)$/.exec(head)?.[1];
	if (!ref) return sha.test(head) ? head : "";
	for (const dir of [gitDir, commonDir]) {
		const loose = read(path.join(dir, ref));
		if (loose && sha.test(loose)) return loose;
	}
	for (const line of (read(path.join(commonDir, "packed-refs")) ?? "").split("\n")) {
		const [id, name] = line.trim().split(" ");
		if (name === ref && sha.test(id)) return id;
	}
	return "";
}

export interface XiegentMemoryOptions {
	colabBus?: ColabOnlineBus;
	csearchRunner?: CsearchRunner;
	csearchIndexRunner?: CsearchRunner;
	csearchScript?: string;
	semanticTimeoutMs?: number;
	sessionIndexTimeoutMs?: number;
	uvBin?: string;
	sessionsRoot?: string;
	memoryHome?: string;
	colabBatchClient?: ColabBatchClient;
	colabBatchNow?: () => number;
	colabBatchStateFile?: string;
	colabBatchProposalsFile?: string;
	colabBatchLockFile?: string;
	csearchHome?: string;
	colabFetch?: typeof fetch;
	env?: Record<string, string | undefined>;
	/** How long session_shutdown waits for memory writes still running (default store.ts SHUTDOWN_WRITE_WAIT_MS). */
	shutdownWriteWaitMs?: number;
	/** Test seam: replaces the Reflection child runner. */
	reflectionRunner?: (prompt: string, signal: AbortSignal) => Promise<string>;
	/** Test seam: replaces the tidy child runner. */
	tidyRunner?: (prompt: string, signal: AbortSignal) => Promise<string>;
	/** Test seam: replaces the wiki ingest child runner. */
	wikiRunner?: (prompt: string, signal: AbortSignal) => Promise<string>;
	/** Test seam: fake clock (epoch ms) for wiki ingest timestamps and unsaved session ids. */
	wikiNow?: () => number;
	/** Test seam: overrides wiki ingest minConversationBytes (default 4096). */
	wikiMinConversationBytes?: number;
	/** Test seam: overrides wiki ingest everyToolCalls. */
	wikiEveryToolCalls?: number;
}

const LEAD_PIN = Symbol.for("xiegent.memory.leadPin.v1");
const leadPinSlot = globalThis as typeof globalThis & { [LEAD_PIN]?: { key: string; text: string } };

/** Pin key (session id, cwd, latest compaction: one made between turns sends no session_compact); undefined when the session id is unavailable. */
function leadPinKey(ctx: { cwd: string; sessionManager?: { getSessionId?: () => unknown; getBranch?: () => Array<{ type: string; id: string }> } }): string | undefined {
	try {
		const id = ctx.sessionManager?.getSessionId?.();
		const compaction = ctx.sessionManager?.getBranch?.().filter((entry) => entry.type === "compaction").pop()?.id;
		return typeof id === "string" && id ? JSON.stringify([id, ctx.cwd, compaction]) : undefined;
	} catch {
		return undefined;
	}
}

export default function xiegentMemory(pi: ExtensionAPI, opts: XiegentMemoryOptions = {}): void {
	const env = opts.env ?? process.env;
	if (isChild(env)) return; // sub-agent: no hooks, tools, commands, bridge
	const config = loadConfig();
	if (config.enabled === false) {
		(globalThis as Record<symbol, unknown>)[BRIDGE_KEY] = { forRole: (_role: string) => "", versionForRole: (_role: string) => "" };
		return;
	}

	const home = opts.memoryHome ?? memoryHome();
	const append = (pi as ExtensionAPI & { appendEntry?: Append }).appendEntry?.bind(pi);
	const proposalsFile = opts.colabBatchProposalsFile ?? defaultProposalsFile(home);
	const seenFile = defaultSeenFile(home);
	const batchCfg = (config.colabBatch ?? {}) as { duplicateThreshold?: number; retroThreshold?: number };
	const sessionsDir = () => opts.sessionsRoot ?? path.join(getAgentDir(), "sessions");
	let sessionIndexStarted = false;
	let sessionIndexAbort: AbortController | undefined;
	let unsubColabOnline: (() => void) | undefined;
	let batchInFlight = false;
	let pendingBatchNotify: { text: string; keys: string[] } | undefined;
	let shutdowned = false;

	const triggerSessionIndex = (): void => {
		if (sessionIndexStarted || isChild(env)) return;
		sessionIndexStarted = true;
		sessionIndexAbort?.abort();
		sessionIndexAbort = new AbortController();
		void runCsearchSessionIndex({
			root: sessionsDir(),
			csearchScript: opts.csearchScript,
			uvBin: opts.uvBin,
			timeoutMs: opts.sessionIndexTimeoutMs,
			csearchRunner: opts.csearchIndexRunner,
			signal: sessionIndexAbort.signal,
		}).catch(() => {});
	};

	const triggerDailyColabBatch = (): void => {
		if (batchInFlight || isChild(env)) return;
		batchInFlight = true;
		void runDailyColabBatch({
			memoryHome: home,
			cwd: sessionCwd ?? process.cwd(),
			sessionsRoot: sessionsDir(),
			now: opts.colabBatchNow,
			client: opts.colabBatchClient,
			csearchHome: opts.csearchHome,
			fetch: opts.colabFetch,
			duplicateThreshold: batchCfg.duplicateThreshold,
			retroThreshold: batchCfg.retroThreshold,
			stateFile: opts.colabBatchStateFile,
			proposalsFile,
			lockFile: opts.colabBatchLockFile,
			seenFile,
		})
			.then((res) => {
				const newGroups = res.newDuplicateGroups ?? 0;
				const grownGroups = res.grownDuplicateGroups ?? 0;
				// A fresh pair inside a group the view already shows changes no group, so it is no news.
				if (!shutdowned && res.ran && newGroups + grownGroups + res.addedRetro > 0) {
					const msgText = `memory batch: 중복 묶음 새로 ${newGroups}개·커짐 ${grownGroups}개, 회고 후보 ${res.addedRetro}건 — /memory proposals로 확인`;
					// Record the keys only when the line is actually shown: now, or when a
					// queued line goes out at the next session_start.
					const keys = proposalKeys(readColabProposals(proposalsFile).proposals);
					if (notifyLine) {
						notifyLine(msgText);
						recordSeenKeys(seenFile, keys);
					} else {
						pendingBatchNotify = { text: msgText, keys };
					}
				}
			})
			.catch(() => {})
			.finally(() => {
				batchInFlight = false;
			});
	};

	const ensureColabSubscribed = (): void => {
		if (unsubColabOnline) return;
		unsubColabOnline = subscribeColabOnline(
			() => {
				// A stale or replayed "online" must not start Colab work while the default session is not loopback (#229).
				if (!loadColabSession({ csearchHome: opts.csearchHome }).ok) return;
				triggerSessionIndex();
				triggerDailyColabBatch();
			},
			{ replayIfOnline: true, bus: opts.colabBus },
		);
	};

	ensureColabSubscribed();
	// Consent switch read once at load for handler registration and /remember;
	// the tool and autoApplyBatch re-read it on every call (§5.1).
	const consentOffAtLoad = isOff("XIEGENT_MEMORY_CONSENT");
	let lead: { cwd: string; text: string } | undefined;
	let legacyNoticeShown = false; // the unmerged-legacy notice is surfaced once per session (reset on session_start)
	let failureNotice: string | undefined | null = null; // null = not computed this session
	const failureNoticeSeenFile = path.join(path.dirname(home), FAILURE_NOTICE_SEEN_FILE);
	const changeFile = path.join(path.dirname(home), CHANGE_FILE); // what the Reflection and the tidy changed, shown once per change (change-notice.ts)
	let sessionCwd: string | undefined; // the active session's cwd; sub-agent memory follows it, not process.cwd()
	let roles: { cwd: string; coding: string; review: string; version: string } | undefined;

	/**
	 * The memory repo's HEAD (7 chars); "" unless `home` itself is a git repo (a parent repo's HEAD must not stand in).
	 * `known` is a HEAD the caller already has (a write's commit): it is used as is. Neither path spawns git.
	 */
	const memoryVersion = (known?: string): string =>
		fs.existsSync(path.join(home, ".git")) ? (known ?? readHeadSha(home)).slice(0, 7) : "";

	/** The masked global+project rules of `cwd`, split by role section. Runs `git rev-parse` (projectId). */
	function roleSections(cwd: string, project?: ProjectIdentity): { c: RoleSections; gItems: string[]; pItems: string[] } {
		const docs = [readRules(home, "global", cwd), readRules(home, "project", cwd, project)].map((t) =>
			parseRules(t ? maskMemory(t) : ""),
		);
		return {
			c: {
				all: [...docs[0].all, ...docs[1].all],
				coding: [...docs[0].coding, ...docs[1].coding],
				review: [...docs[0].review, ...docs[1].review],
			},
			gItems: [...docs[0].all, ...docs[0].coding, ...docs[0].review],
			pItems: [...docs[1].all, ...docs[1].coding, ...docs[1].review],
		};
	}

	function rebuild(cwd: string): void {
		const { c, gItems, pItems } = roleSections(cwd);
		const lines: string[] = [];
		if (gItems.length > 0) lines.push("Global memory:", ...gItems.map(bullet));
		if (pItems.length > 0) lines.push(`Project memory (${projectId(cwd)}):`, ...pItems.map(bullet));
		lead = { cwd, text: lines.join("\n") };
		roles = { cwd, coding: memoryForRole("backend", c), review: memoryForRole("reviewer", c), version: memoryVersion() };
	}

	/**
	 * Recomputes only the sub-agent roles after a memory write. The lead's `<memory>`
	 * text stays as built (its prompt cache must hold); children started later in the
	 * session still see the new line through the bridge.
	 */
	function refreshRoles(cwd: string, project?: ProjectIdentity, head?: string): void {
		const { c } = roleSections(cwd, project);
		roles = { cwd, coding: memoryForRole("backend", c), review: memoryForRole("reviewer", c), version: memoryVersion(head) };
	}

	function ensureBuilt(cwd: string): void {
		if (!lead || !roles || lead.cwd !== cwd || roles.cwd !== cwd) rebuild(cwd);
	}

	const textForRole = (role: string): string => {
		ensureBuilt(sessionCwd ?? process.cwd());
		const r = (role ?? "").toLowerCase();
		if (r === "explore" || r === "librarian" || !roles) return "";
		return r === "reviewer" || r === "security-reviewer" ? roles.review : roles.coding;
	};

	(globalThis as Record<symbol, unknown>)[BRIDGE_KEY] = {
		forRole: (role: string): string => {
			try {
				return textForRole(role);
			} catch {
				return "";
			}
		},
		/** The memory commit (7 chars) the role's rules were built at; "" when the role gets no rules or the store is not git. */
		versionForRole: (role: string): string => {
			try {
				return textForRole(role) ? (roles?.version ?? "") : "";
			} catch {
				return "";
			}
		},
	};

	// ---- Reflection: a tool-less child proposes memory changes; this process validates and commits them (plans/memory.md, phase 2)
	const reflCfg = (config.reflection ?? {}) as { model?: string; fallback?: unknown; thinking?: string; everyToolCalls?: number; selective?: boolean };
	const cwdNow = () => sessionCwd ?? process.cwd();
	let sessionModel: string | undefined;
	const rememberSessionModel = (model?: { provider: string; id: string }) => {
		const provider = model?.provider?.trim();
		const id = model?.id?.trim();
		if (provider && id) sessionModel = `${provider}/${id}`;
	};
	const runMemoryModel = (
		runner: typeof runReflection, prompt: string, signal: AbortSignal,
		configuredModel = reflCfg.model ?? DEFAULT_REFLECTION_MODEL, thinking = reflCfg.thinking ?? "medium",
	) => {
		const candidates = resolveMemoryModelCandidates({
			configuredModel, configuredFallbacks: reflCfg.fallback, sessionModel, agentDir: getAgentDir(), env,
		});
		const cwd = cwdNow();
		return runWithModelFallback(candidates, (model) => runner(prompt, { model, thinking, signal, cwd }), signal);
	};
	let notifyLine: ((line: string) => void) | undefined;
	let tidier: Tidier | undefined; // set below; the reflector's notify triggers it after each Reflection
	// Shared lock: Reflection and tidy must never overlap their whole execute
	// spans, not just their child-model calls. Each runner exposes that span as
	// running/whenIdle; every entry point below serializes against the other.
	const reflectionLogFile = path.join(path.dirname(home), REFLECTION_LOG);
	// A Reflection batch over the rules cap tidies that scope once after Reflection
	// (runForCap skips the cooldown, like the memory tool's path), at most once an hour.
	let reflectCapGoal: TidyCapGoal | undefined;
	let reflectCapTidyAt = 0;
	const runTidyAfterReflection = () => {
		if (!tidier || tidier.running) return; // a pending cap goal waits for the next Reflection
		const goal = reflectCapGoal;
		reflectCapGoal = undefined;
		const nowMs = Date.now();
		if (goal && nowMs - reflectCapTidyAt >= REFLECT_CAP_TIDY_GAP_MS) {
			reflectCapTidyAt = nowMs;
			void tidier.runForCap(goal);
			return;
		}
		void tidier.maybeRun("reflection");
	};
	const reflector = createReflector(
		{
			buildPrompt: buildReflectionPrompt,
			run: (prompt, signal) =>
				opts.reflectionRunner
					? opts.reflectionRunner(prompt, signal)
					: runMemoryModel(runReflection, prompt, signal),
			parse: parseProposals,
			mask: maskMemory,
			readRules: (scope) => readRules(home, scope, cwdNow()),
			listNotes: () => (["global", "project"] as Scope[]).flatMap((scope) => listNotes(home, scope, cwdNow()).map((n) => ({ scope, name: n.name, description: n.description }))),
			relPath: (scope, target) => relPath(scope, target, cwdNow()),
			hashes: (rels) => fileHashes(home, rels),
			applyBatch: async (items, expect, message) => {
				try {
					return await recordBatch("reflection", changeFile, home, readHead, () =>
						autoApplyBatch(
							home,
							items.map((p) => ({ scope: p.scope, target: p.target, action: p.action, text: p.text, old: p.old, cwd: cwdNow() })),
							// Background write: a busier store (multi-process contention) may need
							// longer than the default lock wait.
							{ expect, message, lockWaitMs: 30_000, onDowngrade: (n) => notifyLine?.(consentNotify(n)) },
						),
					);
				} catch (e: unknown) {
					// The rejected proposals are not retried: the next Reflection proposes them again from the conversation.
					if (isCapError(e)) {
						try {
							for (const scope of new Set(items.filter((p) => p.target.startsWith("rules:")).map((p) => p.scope))) {
								const bytes = rulesBytes(home, scope, cwdNow());
								if (!reflectCapGoal || bytes > reflectCapGoal.bytes) reflectCapGoal = { scope, bytes };
							}
						} catch {
							/* the cap goal is best-effort; the original error still reaches the log */
						}
					}
					throw e;
				}
			},
			appendLog: (line) => appendLogLine(reflectionLogFile, line),
			onDeferred: () => recordDeferral(append),
			waitBeforeCompact: async () => {
				while (tidier?.running) await tidier.whenIdle();
			},
			diagnosticLogFile: path.join(path.dirname(home), REFLECTION_DIAGNOSTIC_LOG),
			notify: (line) => {
				notifyLine?.(line);
				// Let tidy check its gate after Reflection, but never inside its
				// whole execute span: the final notify fires before `running`
				// clears (and a duplicate /reflect mid-run notifies "nothing
				// new"), so queue behind whenIdle instead of skipping.
				// maybeRun is gated and silent when a tidy run is in progress.
				if (!tidier || tidier.running) return;
				if (!reflector.running) {
					runTidyAfterReflection();
					return;
				}
				void (async () => {
					while (reflector.running) await reflector.whenIdle();
					runTidyAfterReflection();
				})();
			},
			home,
		},
		{ everyToolCalls: reflCfg.everyToolCalls ?? 25, selective: reflCfg.selective ?? true },
	);
	// ---- Tidy: archives stale notes and merges rules in one revertible commit, after Reflection when a gate fires
	const tidyCfg = (config.tidy ?? {}) as { enabled?: boolean; cooldownHours?: number; maxArchivePerRun?: number; maxRuleRemovalRatio?: number };
	const tidyConfig: TidyConfig = {
		enabled: tidyCfg.enabled ?? true,
		cooldownHours: tidyCfg.cooldownHours ?? 24,
		maxArchivePerRun: tidyCfg.maxArchivePerRun ?? 3,
		maxRuleRemovalRatio: tidyCfg.maxRuleRemovalRatio ?? 0.25,
	};
	const tidyLogFile = path.join(path.dirname(home), TIDY_LOG);
	const lastTidyFile = path.join(home, ".git", LAST_TIDY_FILE);
	let tidyDirty = false; // set when tidy commits, so its notify refreshes only the child role caches
	if (tidyConfig.enabled !== false) {
		tidier = createTidier(
			{
				home,
				mask: maskMemory,
				readRules: (scope) => readRules(home, scope, cwdNow()),
				statNotes: (scope) => statNotes(home, scope, cwdNow()),
				readNote: (scope, name) => readNote(home, scope, cwdNow(), name),
				readRecallLog: () => {
					try {
						return fs.readFileSync(path.join(path.dirname(home), RECALL_LOG), "utf8");
					} catch {
						return "";
					}
				},
				run: (prompt, signal) =>
					opts.tidyRunner
						? opts.tidyRunner(prompt, signal)
						: runMemoryModel(runTidyModel, prompt, signal),
				parse: parseTidyProposals,
				relPath: (scope, target) => relPath(scope, target, cwdNow()),
				hashes: (rels) => fileHashes(home, rels),
				headCommit: () => headCommit(home),
				applyBatch: async (items, expect, message) => {
					const res = await recordBatch("tidy", changeFile, home, readHead, () =>
						autoApplyBatch(
							home,
							items.map((p) => ({ scope: p.scope, target: p.target, action: p.action, text: p.text, old: p.old, cwd: cwdNow() })),
							{ expect, message, onDowngrade: (n) => notifyLine?.(consentNotify(n)) },
						),
					);
					tidyDirty = true;
					return res;
				},
				notify: (line) => {
					if (tidyDirty) {
						tidyDirty = false;
						try {
							refreshRoles(roles?.cwd ?? cwdNow());
						} catch {
							/* children rebuild on the next turn */
						}
					}
					notifyLine?.(line);
				},
				readLastTidy: () => {
					try {
						const n = Number(fs.readFileSync(lastTidyFile, "utf8").trim());
						return Number.isFinite(n) && n > 0 ? n : null;
					} catch {
						return null;
					}
				},
				writeLastTidy: (nowMs) => {
					try {
						fs.writeFileSync(lastTidyFile, `${nowMs}\n`, { mode: 0o600 });
					} catch {
						/* best-effort: the gate treats a missing stamp as "long ago" */
					}
				},
				appendLog: (line) => appendLogLine(tidyLogFile, line),
			},
			{ config: tidyConfig },
		);
	}
	// ---- Wiki ingest (ai-docs): independent trigger, waits for Reflection and tidy, writes wiki pages (R3–R6, R9–R11)
	const wikiCfg = (config.wiki ?? {}) as { enabled?: boolean; model?: string; thinking?: string; everyToolCalls?: number };
	const wikiLogFile = path.join(path.dirname(home), WIKI_LOG);
	const wikiNoticeSeenFile = path.join(path.dirname(home), WIKI_NOTICE_SEEN_FILE);
	const wikiNow = opts.wikiNow ?? Date.now;
	const wikiEnabled = wikiCfg.enabled !== false && !isOff("XIEGENT_WIKI", env);
	const pad2 = (n: number): string => String(n).padStart(2, "0");
	const sessionIdOf = (ctx: unknown, nowMs: number): string => {
		try {
			const sm = (ctx as { sessionManager?: { getSessionFile?: () => unknown } } | null | undefined)?.sessionManager;
			const file = sm?.getSessionFile?.();
			if (typeof file === "string" && file.trim() !== "") return path.basename(file.trim());
		} catch {
			/* fall back to unsaved session id */
		}
		const d = new Date(nowMs);
		return `unsaved-${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
	};
	let ingester: Ingester | undefined;
	if (wikiEnabled) {
		ingester = createIngester(
			{
				buildPrompt: buildIngestPrompt,
				run: (prompt, signal) =>
					opts.wikiRunner
						? opts.wikiRunner(prompt, signal)
						: runMemoryModel(runIngest, prompt, signal, wikiCfg.model, wikiCfg.thinking),
				parse: parseIngestProposals,
				mask: maskMemory,
				listPages: () => {
					const cwd = cwdNow();
					return (["global", "project"] as Scope[]).flatMap((scope) => listWikiPages(home, scope, cwd));
				},
				listIndexLines: () => listWikiIndexLines(home, cwdNow()),
				listPendingRaw: () => listPendingRaw(home, cwdNow()),
				applyWikiBatch: (batchOpts) =>
					applyWikiBatch(home, {
						cwd: cwdNow(),
						trigger: batchOpts.trigger,
						proposals: batchOpts.proposals,
						expect: batchOpts.expect,
						raw: batchOpts.raw,
						now: batchOpts.now,
						lockWaitMs: 30_000,
					}),
				commitRawFailed: (failOpts) =>
					commitRawFailed(home, {
						scope: failOpts.scope,
						cwd: cwdNow(),
						rawStem: failOpts.rawStem,
						reason: failOpts.reason,
						now: failOpts.now,
						lockWaitMs: 30_000,
					}),
				waitBeforeRun: async () => {
					for (;;) {
						if (reflector.running) {
							await reflector.whenIdle();
							await Promise.resolve();
							continue;
						}
						if (tidier?.running) {
							await tidier.whenIdle();
							await Promise.resolve();
							continue;
						}
						break;
					}
				},
				notify: (line) => notifyLine?.(line),
				appendLog: (line) => appendLogLine(wikiLogFile, line),
				readLog: () => {
					try {
						return fs.readFileSync(wikiLogFile, "utf8");
					} catch {
						return "";
					}
				},
				now: wikiNow,
				home,
			},
			{
				everyToolCalls: opts.wikiEveryToolCalls ?? wikiCfg.everyToolCalls ?? reflCfg.everyToolCalls ?? 25,
				minConversationBytes: opts.wikiMinConversationBytes,
			},
		);
	}
	// ---- Recall: BM25 picks notes with no model, one Jev yes/no per note per session, the useful ones are announced (plans/memory.md, phase 3)
	const recallCfg = (config.recall ?? {}) as { enabled?: boolean; threshold?: number };
	let registry: any; // ctx.modelRegistry; Recall judges nothing without it
	let sendLines: ((lines: string[]) => void) | undefined;
	const noteBodyCache = createNoteBodyCache();
	const recaller =
		recallCfg.enabled === false
			? undefined
			: createRecaller(
					{
						// One scope and kind per event-loop turn, and note bodies at most 10 ms at a time: the whole listing of a
						// large store blocks for tens of ms warm and hundreds on the first read of a process.
						listNotes: async () => {
							const cwd = cwdNow();
							const items: RecallNote[] = [];
							for (const scope of ["global", "project"] as Scope[]) {
								const dir = notesDir(home, scope, cwd);
								let start = performance.now();
								for (const n of listNotes(home, scope, cwd)) {
									let body = "";
									try {
										body = noteBodyCache.get(path.join(dir, n.name)).replace(FRONT_MATTER, "");
									} catch {
										/* unreadable note: rank by its description only */
									}
									items.push({ scope, name: n.name, description: n.description, body, kind: "note" });
									if (performance.now() - start < 10) continue;
									await new Promise<void>((resolve) => setImmediate(resolve));
									start = performance.now();
								}
								await new Promise<void>((resolve) => setImmediate(resolve));
							}
							for (const scope of ["global", "project"] as Scope[]) {
								for (const p of listWikiPages(home, scope, cwd)) {
									items.push({
										scope,
										name: `${p.folder}/${p.slug}.md`,
										description: p.title,
										summary: p.summary,
										body: p.body,
										kind: "wiki",
										external: p.trust === "external",
									});
								}
								await new Promise<void>((resolve) => setImmediate(resolve));
							}
							return items;
						},
						rank: rankInSlices,
						judge: async (note, context, signal) => {
							if (!registry) return undefined;
							const started = Date.now();
							const memBody =
								note.kind === "wiki"
									? `${note.description}\n${note.summary ?? ""}\n${note.body}`
									: `${note.description}\n${note.body}`;
							// Mask whole, then cut. Wiki pages also go through wrapWikiText so
							// classifier models see the evidence label and XML-escaped boundary (R8).
							const maskedMem = maskMemory(memBody).slice(0, RECALL_NOTE_CHARS);
							const memoryField =
								note.kind === "wiki"
									? wrapWikiText(maskedMem, {
											path: `${note.scope}/wiki/${note.name}`,
											external: Boolean(note.external),
										})
									: maskedMem;
							// The 3 s limit covers the whole provider chain.
							const res = await classifyJev(
								registry,
								{
									state: `${maskMemory(context).slice(0, RECALL_CONTEXT_CHARS)}\n\nmemory:\n${memoryField}`,
									questions: { useful: { type: "bool", instructions: RECALL_QUESTION } },
								},
								{ maxRetries: 0, timeoutMs: RECALL_TIMEOUT_MS, signal: AbortSignal.any([signal, AbortSignal.timeout(RECALL_TIMEOUT_MS)]) },
							);
							const p = res?.stopReason === "error" || res?.stopReason === "aborted" ? undefined : res?.answers?.useful?.probability;
							logJudgment(path.join(path.dirname(home), RECALL_LOG), {
								t: new Date().toISOString(),
								note: note.kind === "wiki" ? `${note.scope}/wiki/${note.name}` : `${note.scope}/notes/${note.name}`,
								p: typeof p === "number" ? Math.round(p * 1000) / 1000 : null,
								ms: Date.now() - started,
								provider: res?.provider ?? null,
								stop: res?.stopReason ?? null,
							});
							return p;
						},
						notify: (lines) => sendLines?.(lines),
						mask: maskMemory,
						now: Date.now,
					},
					{ threshold: recallCfg.threshold ?? 0.7 },
				);
	// Genuine user messages for consent receipts: interactive input only
	// (§14.8-3, §14.9-4), and only in the TUI. Never blocks the input.
	if (!consentOffAtLoad) {
		pi.on("input", (event, ctx) => {
			try {
				if (isOrcaWorker(env)) return { action: "continue" };
				if (isTuiMode(ctx)) {
					const e = event as unknown as { source?: unknown; text?: unknown };
					const g = genuineFromInput(e.source, e.text);
					if (g) recordGenuine(g.source, g.text);
				}
			} catch {
				/* recording is best-effort */
			}
			return { action: "continue" };
		});
	}
	pi.on("tool_call", (event) => {
		void recaller?.onToolCall(event.toolName, event.input);
	});

	pi.on("tool_execution_end", () => {
		if (isOrcaWorker(env)) return;
		reflector.onToolCall();
		ingester?.onToolCall();
	});
	pi.on("model_select", (event, ctx) => rememberSessionModel(event?.model ?? ctx?.model));
	pi.on("agent_end", (_event, ctx) => rememberSessionModel(ctx?.model));
	pi.on("agent_settled", (_event, ctx) => {
		// Same lock, other direction: skip the automatic Reflection trigger while tidy is
		// anywhere in its execute span. Ingest receives the event directly and waits for
		// both Reflection and tidy before running (R3).
		// Without a UI (print, json) the process exits right after this event and would kill the child mid-run.
		if (isOrcaWorker(env) || ctx.hasUI === false) return;
		// Capture only when due, but in this turn: both consumers must see the same
		// masked branch even if ingest has to wait and the session moves on.
		let messages: ReturnType<typeof toConversation> | undefined;
		const snapshot = () => (messages ??= toConversation(ctx.sessionManager.getBranch()));
		if (!tidier?.running) reflector.onSettled(snapshot);
		ingester?.onSettled(snapshot, sessionIdOf(ctx, wikiNow()));
	});
	registerWorklogHook(pi, { home, env });
	pi.on("session_before_compact", (event, ctx) => {
		if (isOrcaWorker(env) || compactionHeld(ctx.sessionManager, event.reason)) return;
		// Capture now; both consumers may wait for their existing writers. Reflection
		// drains the saved snapshot before reporting idle to wiki ingest.
		const messages = toConversation(event.branchEntries);
		reflector.onBeforeCompact(messages);
		ingester?.onBeforeCompact(messages, sessionIdOf(ctx, wikiNow()));
	});
	pi.on("session_shutdown", async () => {
		shutdowned = true;
		pendingBatchNotify = undefined;
		unsubColabOnline?.();
		unsubColabOnline = undefined;
		sessionIndexAbort?.abort();
		sessionIndexAbort = undefined;
		reflector.shutdown();
		ingester?.shutdown();
		tidier?.shutdown();
		recaller?.shutdown();
		notifyLine = undefined;
		sendLines = undefined;
		clearRecall();
		// A memory write's git is asynchronous (#122), so pi's exit could land between its git calls and leave the
		// lock and the note half done. pi awaits this handler before process.exit: let running writes finish first
		// (bounded), then flush the change records they made.
		await waitForMemoryWrites(opts.shutdownWriteWaitMs);
		await flushMemoryChanges(changeFile);
	});
	pi.registerCommand("reflect", {
		description: "Run memory Reflection now: a child model reads the conversation since the last run and proposes rules or notes to save",
		handler: async (_args, ctx) => {
			rememberSessionModel(ctx?.model);
			ctx.ui.notify("memory: reflecting…", "info");
			// Queue behind a tidy run: wait for its whole span, then start.
			const messages = toConversation(ctx.sessionManager.getBranch());
			while (tidier?.running) await tidier.whenIdle();
			await reflector.reflectNow(messages);
			if (ingester) await ingester.ingestNow(messages, sessionIdOf(ctx, wikiNow()));
		},
	});

	let activeConversation: string | undefined;
	pi.on("session_start", (_event, ctx) => {
		const conversationKey = leadPinKey(ctx) ?? JSON.stringify([ctx.cwd, sessionIdOf(ctx, wikiNow())]);
		if (shutdowned || (activeConversation !== undefined && activeConversation !== conversationKey)) {
			// A result begun against another project's context must never write into this one.
			reflector.resetConversation();
			ingester?.resetConversation();
		}
		activeConversation = conversationKey;
		sessionModel = undefined;
		rememberSessionModel(ctx?.model);
		const startReason = (_event as unknown as { reason?: unknown }).reason;
		if (startReason === "startup" || startReason === "new" || startReason === "resume" || startReason === "fork") {
			resetOrcaWorker(env, ctx.sessionManager?.getBranch?.());
		}
		sessionCwd = ctx.cwd;
		shutdowned = false;
		if (!unsubColabOnline) {
			sessionIndexStarted = false;
			ensureColabSubscribed();
		}
		// A new session id empties the genuine-message log; a reload keeps it,
		// so evidence can only shrink across session changes (§5.4).
		if (!consentOffAtLoad) {
			try {
				const reason = (_event as unknown as { reason?: unknown }).reason;
				if (reason === "startup" || reason === "new" || reason === "resume" || reason === "fork") {
					let key = "";
					try {
						const sm = (ctx as unknown as { sessionManager?: { getSessionId?: () => unknown } }).sessionManager;
						const id = sm?.getSessionId?.();
						if (typeof id === "string") key = id;
					} catch {
						/* no session id: the empty key still separates from a prior id */
					}
					resetConsentSession(key);
				}
			} catch {
				/* the log is best-effort */
			}
		}
		legacyNoticeShown = false;
		// Announce each failed Reflection or tidy run once per newest failing log
		// line: keys are recorded next to the logs so reloads do not repeat the
		// same warning, while a newer failure line (or one after a success) shows.
		const unseenFailures = unseenFailureEntries(
			[
				{ label: "reflection", file: reflectionLogFile },
				{ label: "tidy", file: tidyLogFile },
				{ label: "wiki ingest", file: wikiLogFile },
			],
			failureNoticeSeenFile,
		);
		failureNotice = unseenFailures.length > 0 ? unseenFailures.map((e) => e.line).join("\n") : undefined;
		if (failureNotice) {
			try {
				ctx.ui.notify(failureNotice, "warning");
			} catch {
				/* the notify is best-effort; the prompt line still tells the lead */
			}
			recordSeenFailureKeys(
				failureNoticeSeenFile,
				unseenFailures.map((e) => e.key),
			);
		}
		// Merge the legacy per-checkout dirs proven to be this repo now, before
		// the first before_agent_start builds the <memory> block: until the first
		// write migrated them (prepareProject), those rules and notes were
		// invisible to every read. Best-effort and non-blocking; a dirty store or
		// a foreign lock just leaves it to the next write. Children never get
		// here (the taskDepth guard above registers nothing), so they cannot
		// race for the lock at start-up.
		if (migrateProvenLegacyProjects(home, ctx.cwd)) {
			lead = undefined; // a prompt built before this session must not keep the pre-merge text
			roles = undefined;
		}
		notifyLine = (line) => ctx.ui.notify(line, "info");
		if (pendingBatchNotify) {
			const queued = pendingBatchNotify;
			pendingBatchNotify = undefined;
			try {
				notifyLine(queued.text);
			} catch {
				/* best-effort notify */
			}
			recordSeenKeys(seenFile, queued.keys);
		}
		try {
			if (readColabProposals(proposalsFile).corrupt) {
				ctx.ui.notify("memory proposals: warning — proposals file is corrupted JSON (treating as empty)", "warning");
			}
		} catch {
			/* best-effort notify */
		}
		registry = (ctx as any).modelRegistry ?? registry;
		sendLines = (lines) => {
			// Queued, not sent: recall-carry puts them on the next tool result or run
			// start, so a recall never starts a model request of its own.
			queueRecall(lines);
			try {
				// An entry linked to a tool call, so a split view shows it in Activity (recall-carry).
				if (!showRecall(lines)) ctx.ui.notify(lines.join("\n"), "info");
			} catch {
				/* the screen line is best-effort; the model still gets the lines */
			}
		};
	});
	pi.on("before_agent_start", (event, ctx) => {
		rememberSessionModel(ctx?.model);
		const orcaWorker = syncOrcaWorkerFromPrompt(event.prompt, env);
		sessionCwd = ctx.cwd;
		registry = (ctx as any).modelRegistry ?? registry;
		if (!orcaWorker) void recaller?.onPrompt(event.prompt);
		const pinKey = leadPinKey(ctx);
		const pinned = pinKey ? leadPinSlot[LEAD_PIN] : undefined;
		// ensureBuilt compares cwd only; a new session at the same cwd must read today's rules.
		if (pinned && pinned.key !== pinKey) rebuild(ctx.cwd);
		else ensureBuilt(ctx.cwd);
		// Reuse the first emitted bytes even if a reloaded extension has built a different lead.
		const text = pinned && pinned.key === pinKey ? pinned.text : (lead as { text: string }).text;
		event.systemPromptOptions.sections.memory = text;
		if (pinKey && pinned?.key !== pinKey) leadPinSlot[LEAD_PIN] = { key: pinKey, text };
		if (orcaWorker) return undefined;
		const notices: string[] = [];
		if (!legacyNoticeShown) {
			legacyNoticeShown = true;
			try {
				const notice = unmergedLegacyNotice(home, ctx.cwd);
				if (notice) notices.push(notice);
			} catch {
				/* the notice is best-effort; memory itself must still load */
			}
			if (failureNotice === null) {
				const unseenFailures = unseenFailureEntries(
					[
						{ label: "reflection", file: reflectionLogFile },
						{ label: "tidy", file: tidyLogFile },
						{ label: "wiki ingest", file: wikiLogFile },
					],
					failureNoticeSeenFile,
				);
				failureNotice = unseenFailures.length > 0 ? unseenFailures.map((e) => e.line).join("\n") : undefined;
			}
			if (failureNotice) notices.push(failureNotice);
			try {
				const rawFailed = buildUnseenRawFailedNotice(
					[
						{ scope: "global", scopeKey: "global", logText: readWikiLog(home, "global", ctx.cwd) },
						{ scope: "project", scopeKey: `projects/${projectId(ctx.cwd)}`, logText: readWikiLog(home, "project", ctx.cwd) },
					],
					wikiNoticeSeenFile,
				);
				if (rawFailed) {
					notices.push(rawFailed.text);
					recordWikiNoticeSeen(wikiNoticeSeenFile, rawFailed.keys);
				}
			} catch {
				/* notice is best-effort */
			}
			try {
				const propRead = readColabProposals(proposalsFile);
				if (!propRead.corrupt) {
					// Only proposals not yet shown anywhere (view, clear, batch line) are news.
					const notified = new Set(readSeenKeys(seenFile).notifiedKeys);
					const unseenDupList = propRead.proposals.duplicates.filter((d) => !notified.has(`dup:${d.key}`));
					const unseenRetro = propRead.proposals.retro.filter((r) => !notified.has(`retro:${r.key}`)).length;
					if (unseenDupList.length + unseenRetro > 0) {
						const { newGroups, grownGroups } = classifyDuplicateGroups(
							propRead.proposals.duplicates,
							(d) => !notified.has(`dup:${d.key}`),
						);
						if (newGroups + grownGroups + unseenRetro > 0) {
							notices.push(
								`pending colab batch proposals: ${newGroups} new duplicate group(s), ${grownGroups} grown duplicate group(s), ${unseenRetro} retro candidate(s) (run /memory proposals to review; nothing applied automatically)`,
							);
						}
						recordSeenKeys(seenFile, proposalKeys(propRead.proposals));
					}
				}
			} catch {
				/* notice is best-effort */
			}
		}
		// What the Reflection or the tidy changed since the last turn of any session: one line, once per change (change-notice.ts).
		// `XIEGENT_MEMORY_NOTICE=off` switches it off (the same switch as agy's); the record then stays unshown.
		const changeLine = isOff("XIEGENT_MEMORY_NOTICE") ? undefined : takeMemoryNotice(changeFile);
		if (changeLine) notices.push(changeLine);
		// As a message (the clarify way), not in the section, so the prompt cache holds.
		if (notices.length > 0) {
			return { message: { customType: "xiegent-memory:notice", content: notices.join("\n"), display: false } };
		}
	});

	pi.registerCommand("memory-merge", {
		description: "Merge one legacy per-checkout memory dir into this project (only when it really is the same repo): /memory-merge <dirname>",
		handler: async (args, ctx) => {
			const name = args.trim();
			if (!name || /\s/.test(name)) {
				ctx.ui.notify("xiegent-memory: usage: /memory-merge <dirname>", "error");
				return;
			}
			try {
				const res = await mergeLegacyProjectByName(home, ctx.cwd, name);
				try {
					rebuild(ctx.cwd);
				} catch {
					/* next turn rebuilds */
				}
				ctx.ui.notify(`xiegent-memory: merged ${res.merged} into ${res.into} (commit ${res.commit.slice(0, 8)})`, "info");
			} catch (e: unknown) {
				ctx.ui.notify((e as Error).message, "error");
			}
		},
	});

	pi.on("session_compact", () => {
		delete leadPinSlot[LEAD_PIN];
		lead = undefined;
		roles = undefined;
	});

	pi.registerTool<any, unknown>({
		name: "memory",
		label: "Memory",
		description: [
			"Read and write long-term memory. One git repo holds global memory and per-project memory; every write is committed.",
			"action: add appends a rules line or creates a note; replace swaps old (must occur exactly once) for text; remove deletes the rules line containing old, or the whole note containing old (old must occur exactly once); read prints a rules section or a note; search looks for text (case-insensitive substring) in descriptions and bodies.",
			"scope: global or project (search defaults to both). target: rules:all, rules:coding, rules:review, or notes/<name>.md.",
			"rules:all reaches the lead session only; rules:coding also reaches implementation children and rules:review also reaches reviewer children.",
			TOOL_MARKER_SENTENCE,
			"For notes add, text is a description line followed by the body. Writes are secret-screened and rejected when they look like credentials.",
			"target worklog (project scope): add appends one entry of finished work under a local-time heading in worklog/<YYYY-MM>.md; read and replace take worklog/<YYYY-MM>.md.",
			'A worklog entry is four bullet lines in this order: "- 요청: …", "- 한 일: …", "- 결과: …", "- 남은 일: …".',
			"Convert source material the user asks to add to the wiki into text and add it as raw/<name>.md; if it exceeds 32 KB, split it into <name>-1.md, <name>-2.md.",
		].join("\n"),
		parameters: Type.Object({
			action: Type.Union([Type.Literal("add"), Type.Literal("replace"), Type.Literal("remove"), Type.Literal("read"), Type.Literal("search")]),
			scope: Type.Optional(Type.Union([Type.Literal("global"), Type.Literal("project")])),
			// Optional so search (which scans every note) validates without it; the other actions
			// still refuse an empty target through parseTarget's "bad target" error.
			target: Type.Optional(Type.String()),
			text: Type.Optional(Type.String()),
			old: Type.Optional(Type.String()),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			const action = params.action as Action | "read" | "search";
			const scope = (params.scope ?? (action === "search" ? undefined : "project")) as Scope | undefined;
			const target = String(params.target ?? "");
			const text = params.text ?? "";
			const old = params.old ?? "";
			if (action === "search") {
				const scopes = scope ? [scope] : undefined;
				// A model puts its words in `old` now and then; an empty query matches every note.
				const query = text.trim() ? text : old;
				if (!query.trim()) throw new Error('xiegent-memory: search needs the words to look for in "text"');
				const noteHits = searchNotes(home, query, ctx.cwd, scopes);
				const wikiHits = searchWikiAndRaw(home, query, ctx.cwd, scopes);
				return { content: [{ type: "text", text: formatSearchHits(query, noteHits, wikiHits) }] };
			}
			const parsed = parseTarget(target);
			if (parsed.kind === "worklog" || parsed.kind === "worklog-month") {
				if (scope !== "project") throw new Error(WORKLOG_TARGET_ERROR);
				if (action === "read") {
					if (parsed.kind !== "worklog-month") throw new Error(WORKLOG_TARGET_ERROR);
					return { content: [{ type: "text", text: readWorklog(home, ctx.cwd, parsed.month) }] };
				}
				if (action === "add") {
					if (parsed.kind !== "worklog") throw new Error(WORKLOG_TARGET_ERROR);
					const added = await appendWorklog(home, ctx.cwd, text);
					return { content: [{ type: "text", text: `Saved to project worklog (commit ${added.commit.slice(0, 8)})` }] };
				}
				if (action === "replace" && parsed.kind === "worklog-month") {
					const { res } = await writeOnce(home, { scope, target, action, text, old, cwd: ctx.cwd });
					return { content: [{ type: "text", text: `Saved to project ${target} (commit ${res.commit.slice(0, 8)})` }] };
				}
				throw new Error(WORKLOG_TARGET_ERROR);
			}
			if (action === "read") {
				if (!scope) throw new Error("xiegent-memory: read needs a scope");
				if (parsed.kind === "rules") {
					const items = parseRules(readRules(home, scope, ctx.cwd))[parsed.section];
					return { content: [{ type: "text", text: items.length ? items.map(bullet).join("\n") : "(empty)" }] };
				}
				if (parsed.kind === "wiki" || parsed.kind === "wiki-index") {
					const w = readWikiFile(home, scope, ctx.cwd, target);
					return { content: [{ type: "text", text: wrapWikiText(maskMemory(w.text), { path: w.relPath, external: w.external }) }] };
				}
				if (parsed.kind === "raw") {
					const r = readRawFile(home, scope, ctx.cwd, target);
					return { content: [{ type: "text", text: wrapWikiText(maskMemory(r.text), { path: r.relPath, external: true }) }] };
				}
				return { content: [{ type: "text", text: readNote(home, scope, ctx.cwd, parsed.name) }] };
			}
			if (parsed.kind === "wiki" || parsed.kind === "wiki-index") {
				throw new Error("xiegent-memory: wiki targets can only be written by wiki ingest");
			}
			if (!scope) throw new Error("xiegent-memory: a scope is required");
			const writeReq: WriteRequest = {
				scope,
				target,
				action: action as Action,
				text,
				old,
				cwd: ctx.cwd,
				...(parsed.kind === "raw" ? { now: new Date(wikiNow()) } : {}),
			};
			let res: WriteResult;
			let capNote: string | undefined;
			let downgraded = 0;
			if (!tidier) {
				try {
					({ res, downgraded } = await writeOnce(home, writeReq));
				} catch (e: unknown) {
					if (!isCapError(e)) throw e;
					throw new Error(`${(e as Error).message}; cannot fix with auto-tidy: memory tidy${tidyConfig.enabled === false ? " is disabled (tidy.enabled false)" : " is off"}`);
				}
			} else {
				// Reflection and tidy share the memory repo's hashes: never run a cap tidy under a live Reflection.
				const waitOther = async () => {
					while (reflector.running) await reflector.whenIdle();
				};
				({ res, note: capNote, downgraded } = await writeAfterCapTidy(home, writeReq, tidier, waitOther));
			}
			try {
				const cwd = roles?.cwd ?? sessionCwd ?? ctx.cwd;
				// res.commit is the HEAD the write just committed (store.ts applyBatch): no sync rev-parse on the write path.
				refreshRoles(cwd, await projectIdentityAsync(cwd), res.commit || undefined);
			} catch {
				/* children rebuild on the next turn; a failed refresh must not fail the write */
			}
			const saved = `Saved to ${scope} ${target} (commit ${res.commit.slice(0, 8)})${capNote === undefined ? "" : `\n${capNote}`}`;
			return { content: [{ type: "text", text: downgraded >= 1 ? `${saved}\n${consentLine(downgraded)}` : saved }] };
		},
	});

	pi.registerTool<any, unknown>({
		name: "session_search",
		description: [
			"Search past pi session transcripts, read-only. Indexes user and assistant text only (never thinking or tool output).",
			"scope: project (default) matches sessions whose header cwd equals the current one; all searches every project.",
			"limit: hits to return (default 5, max 20). The first line reports how many sessions were scanned and what was skipped.",
			"date: YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD (local dates, at most 31 days) keeps sessions started in that range; with an empty query it lists each session's first user message.",
		].join("\n"),
		parameters: Type.Object({
			query: Type.String({ description: "Words to look for; Korean is matched by 2-character grams." }),
			scope: Type.Optional(Type.Union([Type.Literal("project"), Type.Literal("all")])),
			limit: Type.Optional(Type.Number({ description: "Hits to return, 1..20 (default 5)." })),
			date: Type.Optional(Type.String({ description: "YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD (local dates, at most 31 days)." })),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			const sessionFile = ctx.sessionManager?.getSessionFile?.();
			const text = await searchSessionsHybrid({
				root: sessionsDir(),
				query: String(params.query ?? ""),
				scope: params.scope === "all" ? "all" : "project",
				limit: typeof params.limit === "number" ? params.limit : undefined,
				date: typeof params.date === "string" ? params.date : undefined,
				cwd: ctx.cwd,
				excludeFile: sessionFile,
				semanticTimeoutMs: opts.semanticTimeoutMs,
				csearchScript: opts.csearchScript,
				uvBin: opts.uvBin,
				csearchRunner: opts.csearchRunner,
			});
			return { content: [{ type: "text", text: sessionFile ? text : `${text}\n(current session file unknown; no file excluded)` }] };
		},
	});

	pi.registerCommand("remember", {
		description: "Save text to long-term memory: asks the lead to store it with the memory tool, choosing scope and target from the content",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text) return;
			// The argument is the user's own typing (commands fire no input
			// event), so record it before the extension-sourced re-ask below.
			if (!consentOffAtLoad && isTuiMode(ctx)) {
				try {
					recordGenuine("command", text);
				} catch {
					/* recording is best-effort */
				}
			}
			pi.sendUserMessage(`Save the following with the memory tool. Choose scope and target to fit the content:\n\n${text}`);
		},
	});

	pi.registerCommand("memory", {
		description: `Show memory rules, notes, and recent commits (/memory stats shows branch recall batches and deferrals; /memory feedback helpful|irrelevant|repeated rates the latest batch; /memory reload rebuilds the injected prompt; /memory tidy runs cleanup now; /memory proposals [clear] reviews batch proposals). ${SECRET_LIMIT}`,
		handler: async (args, ctx) => {
			const trimmedArgs = args.trim();
			if (/^(?:stats|feedback)(?:\s|$)/.test(trimmedArgs)) {
				const message = handleEffectiveness(trimmedArgs, ctx.sessionManager.getBranch(), append, getUiLanguage(), latestRecallUnrecorded());
				if (message !== undefined) ctx.ui.notify(message, "info");
				return;
			}
			if (trimmedArgs === "reload") {
				rebuild(ctx.cwd);
				const pinKey = leadPinKey(ctx);
				if (pinKey) leadPinSlot[LEAD_PIN] = { key: pinKey, text: (lead as { text: string }).text };
				ctx.ui.notify("memory: reloaded from HEAD", "info");
				return;
			}
			if (trimmedArgs === "tidy") {
				if (!tidier) {
					ctx.ui.notify("memory tidy is disabled", "info");
					return;
				}
				if (reflector.running || tidier.running) {
					ctx.ui.notify("memory tidy: busy — reflection or tidy is already running", "info");
					return;
				}
				rememberSessionModel(ctx?.model);
				ctx.ui.notify("memory: tidying…", "info");
				await tidier.runNow();
				return;
			}
			if (trimmedArgs === "proposals") {
				const propRead = readColabProposals(proposalsFile);
				if (propRead.corrupt) {
					ctx.ui.notify("memory proposals: warning — proposals file is corrupted JSON (treating as empty)", "warning");
					return;
				}
				ctx.ui.notify(formatColabProposals(propRead.proposals), "info");
				// Reviewing counts as seen: the first-turn notice must not repeat these.
				recordSeenKeys(seenFile, proposalKeys(propRead.proposals));
				return;
			}
			if (trimmedArgs === "proposals clear") {
				// Dismiss the keys before clearing: a corrupt file has no keys, and the
				// clear still happens.
				const keys = proposalKeys(readColabProposals(proposalsFile).proposals);
				recordSeenKeys(seenFile, keys, keys);
				clearColabProposals(proposalsFile);
				ctx.ui.notify("memory proposals: cleared", "info");
				return;
			}
			const out: string[] = [];
			out.push(`## global rules (${path.join(home, "global", "rules.md")})`, readRules(home, "global", ctx.cwd) || "(empty)");
			out.push(`## project rules (${path.join(scopeDir(home, "project", ctx.cwd), "rules.md")})`, readRules(home, "project", ctx.cwd) || "(empty)");
			out.push("## notes");
			for (const s of ["global", "project"] as Scope[]) {
				for (const n of listNotes(home, s, ctx.cwd)) out.push(`- ${s}/${n.name} — ${n.description}`);
			}
			out.push("## recent commits (5)", ...recentCommits(home, 5), "");
			const lastChange = lastChangeLine(changeFile);
			if (lastChange) out.push(lastChange, "");
			out.push(SECRET_LIMIT);
			ctx.ui.notify(out.join("\n"), "info");
		},
	});
}
