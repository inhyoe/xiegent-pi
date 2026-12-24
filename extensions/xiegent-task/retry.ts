import { execFile } from "node:child_process";
import * as path from "node:path";

import { encodeTaskEnv } from "../shared/task-env.ts";
import { isAgyModel } from "./agy-child.ts";
import { isManagedChildModel } from "./managed-child.ts";
import { docsMcpEnabled, isDocsMcpStorageBroken } from "./docs-mcp.ts";
import { nextOnLimit, type LimitCandidate } from "./role-routing.ts";

/** The child-spawn inputs that end up as PI_TASK_* environment values. A subset of ChildSpec. */
export interface ChildEnvSpec {
	target?: string;
	tools?: string[];
	bashAllow?: string;
	gitWrite?: boolean;
	finalFormat?: string;
	finalHint?: string;
	files?: string[];
	mustRead?: string[];
	mustReport?: string[];
	editLimit?: "small";
}

/**
 * Environment for one child process. Pure across its inputs except for the base
 * environment it extends (process.env by default). The context-mode store lives
 * inside the child's tmpDir, so parallel children never share one SQLite DB.
 */
export function childEnv(opts: {
	tmpDir: string;
	spec: ChildEnvSpec;
	depth: number;
	env?: NodeJS.ProcessEnv;
	argv?: string[];
	mailbox?: string;
}): NodeJS.ProcessEnv {
	const ctxModeDir = path.join(opts.tmpDir, "context-mode");
	const base = opts.env ?? process.env;
	return {
		...base,
		PI_TASK_ROLE: opts.spec.target?.startsWith("agent:") ? opts.spec.target.slice("agent:".length) : "",
		...encodeTaskEnv({
			depth: opts.depth + 1,
			bashAllow: opts.spec.bashAllow ? opts.spec.bashAllow.split(",") : [],
			gitWrite: opts.spec.gitWrite ?? false,
			finalFormat: opts.spec.finalFormat,
			finalHint: opts.spec.finalHint,
			files: opts.spec.files ?? [],
			mustRead: opts.spec.mustRead ?? [],
			mustReport: opts.spec.mustReport ?? [],
			editLimit: opts.spec.editLimit,
			mailbox: opts.mailbox,
			// Not for a planner (edit and write, but no bash) or a role with a list of commands: neither reaches such a file otherwise.
			tempFiles: opts.spec.tools?.includes("bash") === true && !opts.spec.bashAllow,
		}),
		CONTEXT_MODE_DATA_DIR: ctxModeDir,
		CONTEXT_MODE_DIR: ctxModeDir,
		// A parent started with --no-mcp/--no-tools/-nt (or XIEGENT_DOCS_MCP=off) keeps children off too:
		// flags do not travel in the environment, so they are re-encoded as the env switch.
		...(!docsMcpEnabled(base, opts.argv ?? process.argv) ? { XIEGENT_DOCS_MCP: "off" } : {}),
		...(isDocsMcpStorageBroken() ? { XIEGENT_DOCS_MCP_QUARANTINED: "1" } : {}),
	};
}

export const LIMIT_COOLDOWN_MS = 30 * 60_000;
const MAX_QUOTA_REST_MS = 24 * 60 * 60_000;
const RESET_AT_RE = /\bresets? at (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2}))/i;
const ISO_PARTS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|([+-]\d{2}):(\d{2}))$/i;

/** Computes the epoch ms until which a model should rest after a rate/access limit error. */
export function restUntil(error: string | undefined, limit: "quota" | "refused" | "denied", now: number): number {
	if (limit === "refused") return Number.POSITIVE_INFINITY;
	if (limit === "denied" || !error) return now + LIMIT_COOLDOWN_MS;
	const match = RESET_AT_RE.exec(error);
	if (!match) return now + LIMIT_COOLDOWN_MS;
	const iso = match[1];
	const parts = ISO_PARTS_RE.exec(iso);
	if (!parts) return now + LIMIT_COOLDOWN_MS;
	const year = Number(parts[1]);
	const month = Number(parts[2]);
	const day = Number(parts[3]);
	const hour = Number(parts[4]);
	const minute = Number(parts[5]);
	const second = parts[6] !== undefined ? Number(parts[6]) : 0;
	if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
		return now + LIMIT_COOLDOWN_MS;
	}
	if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) {
		return now + LIMIT_COOLDOWN_MS;
	}
	if (parts[7] !== undefined) {
		const offHour = Math.abs(Number(parts[7]));
		const offMinute = Number(parts[8]);
		if (offHour > 23 || offMinute > 59) return now + LIMIT_COOLDOWN_MS;
	}
	const parsed = Date.parse(iso.toUpperCase());
	if (!Number.isFinite(parsed) || parsed <= now) return now + LIMIT_COOLDOWN_MS;
	const cap = now + MAX_QUOTA_REST_MS;
	return parsed > cap ? cap : parsed;
}
const QUOTA_RE =
	/\b429\b|\brate[ _-]?limit(?:ed|s|ing|_error|_exceeded|_reached)?\b|\bquota[ _-](?:exceeded|exhausted|reached)|\bexceeded (?:your |the )?(?:current |daily |monthly )?quota|\busage[ _-]?limit(?:_reached|_exceeded)?\b|\busagelimit(?:reached|exceeded)\b|\bresource[ _-]?exhausted\b|too many requests|insufficient[ _](?:balance|credits?|funds|quota)|out of credits|credit balance is too low/i;
/** A 429 / RESOURCE_EXHAUSTED body with no limit wording (resets, quota, usage or rate limit, credits) is a rejection, not a confirmed quota. */
const UNCONFIRMED_429_RE = /\b429\b|\bresource[ _-]?exhausted\b|too many requests/i;
const CONFIRMED_LIMIT_RE = /(?:^|[^a-z0-9])(?:resets?|quotas?)(?:$|[^a-z0-9])|\busage[ _-]?limit|\brate[ _-]?limit|insufficient|credit/i;
function quotaWording(error: string | undefined): string {
	return typeof error === "string" && UNCONFIRMED_429_RE.test(error) && !CONFIRMED_LIMIT_RE.test(error) ? "server rejected (429), not a confirmed quota" : "usage limit";
}
/**
 * The provider says the model does not exist, though it does: meta answered 404 model_not_found mid-run on a
 * listed model (2026-10-24, five tasks) while the same model worked again minutes later. Treated like a usage
 * limit: switch to the fallback now and rest the model for LIMIT_COOLDOWN_MS, not for the whole session.
 */
const MODEL_MISSING_RE =
	/\bmodel_not_found\b|\bmodel (?:was )?not found\b|\bmodel\s+["'][^"']*["']\s+(?:was )?not found\b|\bno models? match(?:es)? pattern\b|requested model (?:was )?not found|\bno such model\b|\bunknown model\b/i;
/**
 * A refused key, or an account whose plan never offers the model: Codex answers "The 'gpt-6.2-astra' model is not supported
 * when using Codex with a ChatGPT account." on one ChatGPT account while another runs it (2026-12-05). Resting that account's
 * model for the session lets account rotation skip it instead of failing once per child.
 */
const REFUSED_RE = /\b401\b|unauthori[sz]ed|invalid[ _]api[ _]key|(?:key|subscription|plan|token) (?:has )?expired|no api key|\bmodel is not supported when using codex with a chatgpt account\b/i;
/** 403-class errors: a transient access denial. Rests the model for LIMIT_COOLDOWN_MS, not the session. */
const DENIED_RE = /\b403\b|forbidden|permission[ _]error|access denied|client_attestation_denied/i;
/** Classifies a provider error message: a usage limit or missing model ("quota"), a refused key ("refused"), a transient access denial ("denied"), or anything else (undefined). A 403 whose text also matches REFUSED_RE stays refused. */
export function limitKind(error: string | undefined): "quota" | "refused" | "denied" | undefined {
	if (!error) return undefined;
	if (QUOTA_RE.test(error) || MODEL_MISSING_RE.test(error)) return "quota";
	if (REFUSED_RE.test(error)) return "refused";
	if (DENIED_RE.test(error)) return "denied";
	return undefined;
}
/**
 * pi's own startup diagnostics for an unknown --model, matched as whole lines. Unlike `limitKind`
 * (for provider error messages from an assistant message), this is the only classifier that may run
 * on child stderr, and only for a child that produced no assistant activity: text a tool or the
 * model merely mentions (e.g. `expects model not found`) must never rest a healthy model.
 */
const STARTUP_MODEL_MISSING_RE = /^(?:Error: Model "[^"]+" not found\.|Warning: No models match pattern "[^"]+")/m;
/** Classifies child stderr as a startup missing-model failure ("quota"), or anything else (undefined). */
export function startupStderrLimitKind(stderr: string | undefined): "quota" | undefined {
	if (!stderr) return undefined;
	return STARTUP_MODEL_MISSING_RE.test(stderr) ? "quota" : undefined;
}
function storedLoginRefused(error: string | undefined): boolean {
	return !!error && (/\bsign-in is no longer valid\b/i.test(error) ||
		(/\bOAuth refresh failed for [\w.-]+(?=[:\s]|$)/i.test(error) &&
			/\b(?:invalid_grant|invalid_refresh_token|refresh_token_(?:expired|invalidated|reused))\b/i.test(error)));
}

/** The slice of pi's model registry this module needs: `ModelRegistry.find(provider, modelId)` from ctx.modelRegistry. */
export interface ModelRegistryLike {
	find(provider: string, modelId: string): unknown;
}

/**
 * True when pi's registry knows `model` ("provider/id"; the id may contain further slashes).
 * An absent model, an absent registry, or a registry without `find` (older pi, test stubs) all
 * count as known, so behaviour is unchanged when no registry check is possible.
 */
export function modelKnown(registry: ModelRegistryLike | undefined | null, model: string | undefined): boolean {
	if (!model || !registry || typeof registry.find !== "function") return true;
	const i = model.indexOf("/");
	if (i <= 0 || i === model.length - 1) return true;
	try {
		return registry.find(model.slice(0, i), model.slice(i + 1)) != null;
	} catch {
		return true; // a broken registry must not block spawning
	}
}

export interface RoleModelConfig {
	model?: string;
	fallback?: string[];
	panel?: Array<{ model?: string }>;
	route?: { simple?: string[] };
}

/** Every model id a task config names (model, fallback, route.simple, panel), first-seen order. */
export function configuredModelIds(config: { agents?: Record<string, RoleModelConfig>; categories?: Record<string, RoleModelConfig> }): string[] {
	const out: string[] = [];
	const push = (m: string | undefined): void => {
		if (m && !out.includes(m)) out.push(m);
	};
	for (const roles of [config.agents, config.categories]) {
		for (const role of Object.values(roles ?? {})) {
			push(role.model);
			for (const m of role.fallback ?? []) push(m);
			for (const m of role.route?.simple ?? []) push(m);
			for (const p of role.panel ?? []) push(p.model);
		}
	}
	return out;
}

/** Configured model ids the registry does not know; empty when no registry check is possible. */
export function unknownConfiguredModels(
	config: { agents?: Record<string, RoleModelConfig>; categories?: Record<string, RoleModelConfig> },
	registry: ModelRegistryLike | undefined | null,
): string[] {
	if (!registry || typeof registry.find !== "function") return [];
	return configuredModelIds(config).filter((m) => !modelKnown(registry, m));
}

export const RESUME_NOTE =
	"Note: an earlier attempt at this task on another model stopped partway because of a usage limit. Files may already be partly changed. Check `git status` and `git diff` first, then finish the task from where it stopped.";

const READ_ONLY_TOOLS = new Set(["read", "grep", "find", "ls"]);

/** Minimal shape runWithRetry needs from the child spec. ChildSpec in index.ts satisfies this. */
export interface RetrySpec {
	model?: string;
	fallback?: string[];
	tools: string[];
	bashAllow?: string;
	prompt: string;
	retries?: number;
	/** Where the child works; its git HEAD tells whether the child made a commit (used with `limitRoute`). */
	cwd?: string;
	/**
	 * Mode A and B role children only (index.ts sets it when the model came from config/role-model-table.json): on a usage
	 * limit, and on a retryable non-limit error before any edit (#164), the child is handed over to the next of these
	 * candidates instead of the next `fallback` model, and never to another company once it has made a commit (spec 1-3).
	 * Absent: the limit and retry handling is exactly what it always was.
	 */
	limitRoute?: { role?: string; candidates: LimitCandidate[]; fallback?: LimitCandidate[] };
}
/** Minimal shape runWithRetry needs from the child state. ChildState in index.ts satisfies this. */
export interface RetryState {
	model?: string;
	target?: string;
	limit?: "quota" | "refused" | "denied" | undefined;
	/** Set when an opt-in managed child stopped with a non-retryable terminal/control failure. */
	managedTerminal?: { retryable: false; reason: string; runId?: string; confirmed?: boolean; promptNotSent?: boolean };
	status: string;
	usage: { toolCalls: number };
	failures: number;
	items: { type: string; text?: string }[];
	error?: string;
	output: string;
	endedAt?: number;
}

export function createRetrier<S extends RetrySpec, T extends RetryState, O = unknown>(deps: {
	runChild: (
		spec: S & { model?: string; prompt: string; handoverOnLimit?: () => boolean },
		state: T,
		maxConcurrent: number,
		signal: AbortSignal | undefined,
		onChange: () => void,
		opts?: O,
	) => Promise<T>;
	rests: Map<string, number>;
	maskModel: (m: string | undefined) => string | undefined;
	isDone?: (s: T) => boolean;
	/** False for a model pi's registry does not know; those are skipped before spawning. Absent: no check. */
	isModelKnown?: (model: string | undefined) => boolean;
	/** Fail-fast error when every model in the chain is unknown to the registry. */
	unknownModelError?: (skipped: string[], state: T) => string;
	/** The git HEAD of a working directory, or undefined when it is not a repository (or has no commit yet). Absent: no commit is ever detected. */
	headOf?: (cwd: string) => string | undefined | Promise<string | undefined>;
	/** Whether `after` has at least one commit not reachable from `before` (`git rev-list before..after`). Absent: any HEAD change counts as committed. */
	hasNewCommits?: (cwd: string, before: string, after: string) => boolean | undefined | Promise<boolean | undefined>;
	/** One line per limit handover or stop (index.ts writes it to the route log). */
	note?: (line: string) => void;
	/** Observes login loss or a completed attempt, with only the provider id. */
	onProviderLogin?: (provider: string, event: "ended" | "completed") => void;
	/**
	 * `<base>/<id>` when a model is on one of several accounts of the same company (the account hook's accountGroupOf), else
	 * undefined. A non-limit failure moves to the next chain entry of the same group without using a retry (account
	 * rotation). Absent: every move uses a retry, as before.
	 */
	accountGroup?: (model: string) => string | undefined;
	/** Clock for model rest comparisons (default Date.now). */
	now?: () => number;
}): {
	runWithRetry: (
		spec: S,
		state: T,
		maxConcurrent: number,
		retries: number,
		signal: AbortSignal | undefined,
		onChange: () => void,
		opts?: O,
	) => Promise<T>;
} {
	const { runChild, rests, maskModel } = deps;
	const nowFn = deps.now ?? (() => Date.now());
	const isDone = deps.isDone ?? ((s: T) => s.status !== "queued" && s.status !== "running");
	const reportProviderLogin = (model: string | undefined, event: "ended" | "completed"): void => {
		const provider = model && /^([\w.-]+)\//.exec(model)?.[1];
		if (!provider || provider === "agy") return;
		try {
			deps.onProviderLogin?.(provider, event);
		} catch {
			// A broken notification must not affect retries or results.
		}
	};
	const groupOf = (m: string | undefined): string | undefined => {
		if (!m || !deps.accountGroup) return undefined;
		try {
			return deps.accountGroup(m);
		} catch {
			return undefined;
		}
	};
	/**
	 * Runs a child with automatic retries. A failed attempt is retried when the child cannot have
	 * changed anything (read-only tools, or no tool call made in that attempt); timeouts and aborts are
	 * not retried. Routed retries follow table order before the configured fallback.
	 */
	async function runWithRetry(
		spec: S,
		state: T,
		maxConcurrent: number,
		retries: number,
		signal: AbortSignal | undefined,
		onChange: () => void,
		opts?: O,
	): Promise<T> {
		// An account left before ready stays out of this task even if its shared cooldown expires.
		const left = new Set<string>();
		const available = (model: string | undefined) => !model || (!left.has(model) && (rests.get(model) ?? 0) <= nowFn());
		const pendingSteers: string[] = [];
		const rawChain = [spec.model, ...(spec.fallback ?? [])];
		let chain = rawChain;
		// Models pi does not know are skipped before spawning, like a missing model: note each
		// skip and move to the next model; with none left, fail fast instead of spawning a
		// child that can only die at startup.
		const isKnown = deps.isModelKnown;
		if (isKnown) {
			const skipped: string[] = [];
			// Raw ids stay in `chain` for spawning; `skipped` only feeds diagnostics stored in the
			// session-persisted state, so each id is masked like state.model.
			chain = rawChain.filter((m) => {
				if (isKnown(m)) return true;
				if (m) skipped.push(maskModel(m) ?? "");
				return false;
			});
			if (chain.length === 0 && rawChain.some((m) => m)) {
				state.status = "error";
				state.error = deps.unknownModelError?.(skipped, state) ?? `model ${skipped.map((m) => `"${m}"`).join(", ")} not known to pi`;
				state.endedAt = Date.now();
				if (!state.output) state.output = "(no output)";
				onChange();
				return state;
			}
			for (const m of skipped) state.items.push({ type: "text", text: `model ${m} is not known to pi; skipped to the next model` });
		}
		// A child with edit or write can change files, so a failed attempt after a tool call is not "no edits".
		const canEdit = spec.tools.some((t) => t === "edit" || t === "write");
		const readOnly = !canEdit && (spec.bashAllow !== undefined || spec.tools.every((t) => READ_ONLY_TOOLS.has(t)));
		retries = spec.retries ?? retries;
		/** First model at or after `from` that is not resting after a usage limit, or -1 when there is none. */
		const nextAvailable = (from: number) => {
			for (let i = from; i < chain.length; i++) if (available(chain[i])) return i;
			return -1;
		};
		let idx = 0;
		if (spec.limitRoute) {
			if (!available(chain[0])) {
				const initial = nextOnLimit({
					candidates: spec.limitRoute.candidates,
					fallback: spec.limitRoute.fallback,
					current: chain[0],
					committed: false,
					resting: (m) => !available(m),
				});
				if (initial.ok) {
					deps.note?.(`role-model ${spec.limitRoute.role ?? "child"}: ${initial.line}`);
					chain = [initial.model, ...chain.filter((m) => m !== initial.model)];
				}
			}
		} else {
			idx = Math.max(0, nextAvailable(0)); // every model resting: still try the first, so a task never fails without an attempt
		}
		let prompt = spec.prompt;
		const headOf = async (): Promise<string | undefined> => {
			try {
				return spec.cwd ? await deps.headOf?.(spec.cwd) : undefined;
			} catch {
				return undefined;
			}
		};
		const hasNewCommitsFn = deps.hasNewCommits ?? (deps.headOf === gitHeadOf ? gitHasNewCommits : undefined);
		const checkNewCommits = async (before: string, after: string): Promise<boolean | undefined> => {
			if (!hasNewCommitsFn || !spec.cwd) return true;
			try {
				return await hasNewCommitsFn(spec.cwd, before, after);
			} catch {
				return undefined;
			}
		};
		/**
		 * Mode A only: when a failed agy attempt moves the child to a role-table candidate marked low independence, notes
		 * the switch ("독립성 낮음") and returns the attempt line's reason; undefined for any other move. A plain non-limit
		 * failure of a pi child writes its own line (the table branch below).
		 */
		const lowIndependenceWhy = (from: string | undefined, to: string | undefined): string | undefined => {
			if (!spec.limitRoute || !to || to === from) return undefined;
			const target = [...spec.limitRoute.candidates, ...(spec.limitRoute.fallback ?? [])].find((c) => c.model === to);
			if (!target?.low) return undefined;
			const line = `non-limit failure on ${from}; switching to ${to}${target.company ? ` (${target.company})` : ""} (low independence)`;
			deps.note?.(`role-model ${spec.limitRoute.role ?? "child"}: ${line}`);
			return ` (${line})`;
		};
		let committed = false; // the child made a commit in this task (any attempt): its company stays from then on
		// Edits of any attempt may be uncommitted, and an agy write child works in a clone of HEAD that lacks them: no handover
		// goes to one from then on. An agy reviewer sees the worktree directly or via a review snapshot.
		let touched = false;
		const handoverClosed = (m: string): boolean => !available(m) || (touched && isAgyModel(m) && state.target !== "agent:reviewer");
		// Only for the moves that used to read `chain`, which has no unknown model. A limit still reaches a configured fallback
		// the registry does not list (no login filter there).
		const unknownToPi = (m: string): boolean => isKnown?.(m) === false;
		/** Entries this task already ran on: moving back to one uses a retry, so account rotation cannot loop. */
		const tried = new Set<string | undefined>();
		for (let attempt = 0; ; ) {
			const toolsBefore = state.usage.toolCalls;
			const headBefore = spec.limitRoute ? await headOf() : undefined;
			const model = chain[idx];
			state.model = maskModel(model);
			// Headless agy has no RPC steer command. Keep the queue for a handover if it skips or fails.
			const text = pendingSteers.length && isAgyModel(model) ? [prompt, ...pendingSteers].join("\n\n") : prompt;
			tried.add(model);
			// Asked while this attempt runs: a usage limit ends pi's own retry on the same account only when the limit handover
			// below has another entry to go to. A follow-up after this function returned has no handover and keeps pi's retry.
			// A tool call in this attempt may have made a commit, so the table route then counts only same-company candidates.
			let live = true;
			const from = idx;
			const account = model?.split("/")[0];
			const handoverOnLimit = (): boolean =>
				live &&
				!isManagedChildModel(model) &&
				(spec.limitRoute
					? nextOnLimit({ candidates: spec.limitRoute.candidates, fallback: spec.limitRoute.fallback, current: model, committed: committed || state.usage.toolCalls > toolsBefore, resting: handoverClosed }).ok
					: nextAvailable(from + 1) >= 0);
			try {
				await runChild({ ...spec, model, prompt: text, pendingSteers, handoverOnLimit }, state, maxConcurrent, signal, onChange, opts);
			} finally {
				live = false;
			}
			if (signal?.aborted) return state;
			if (state.status !== "error") {
				if (deps.onProviderLogin && state.status === "completed") reportProviderLogin(model, "completed");
				return state;
			}
			// Only the parent's unopened ready gate proves that a handover cannot duplicate the request.
			const terminal = state.managedTerminal;
			const identity = terminal?.promptNotSent === true && terminal.reason === "identity_unknown" && terminal.confirmed === true;
			const readyTimeout = terminal?.promptNotSent === true && terminal.reason === "ready_timeout";
			if (!identity && !readyTimeout && (terminal?.retryable === false || isManagedChildModel(model))) return state;
			if (deps.onProviderLogin && (identity || (!terminal && state.limit !== "quota" && storedLoginRefused(state.error)))) {
				reportProviderLogin(model, "ended");
			}
			if ((identity || readyTimeout) && model) left.add(model);
			const loginError = identity ? `managed child stopped (identity_unknown) on ${state.model}; sign in again with /login ${state.model?.split("/")[0]}` : undefined;
			const limit = identity ? "denied" : readyTimeout ? undefined : state.limit;
			if (limit && model) rests.set(model, restUntil(state.error, limit, nowFn()));
			// Failed agy turns are read-only or confined to a clone; only a native attempt may have edited the worktree.
			const agyAttempt = isAgyModel(model);
			const edited = !readOnly && !agyAttempt && state.usage.toolCalls > toolsBefore;
			touched ||= edited;
			let next: number;
			let why: string | undefined;
			const wording = limit === "quota" ? quotaWording(state.error) : limit ? "usage limit" : "non-limit failure";
			if (!terminal && spec.limitRoute && (limit || (!edited && !state.error?.startsWith("timed out")))) {
				// Check commits before a non-limit handover too, including a failed agy attempt.
				// Mode A table child: the next role-table candidate (or configured fallback before commit),
				// and the same company only once a commit exists. A failed HEAD read after a known HEAD retries once;
				// if still unreadable, stop with "커밋 여부 확인 불가" rather than assuming a commit or switching company.
				let commitCheckFailed = false;
				if (!committed) {
					let headAfter = await headOf();
					if (headBefore !== undefined && headAfter === undefined) {
						headAfter = await headOf();
						if (headAfter === undefined) commitCheckFailed = true;
					}
					if (!commitCheckFailed && headAfter !== headBefore) {
						if (headBefore === undefined) {
							committed = true;
						} else if (headAfter !== undefined) {
							let created = await checkNewCommits(headBefore, headAfter);
							if (created === undefined) created = await checkNewCommits(headBefore, headAfter);
							if (created === undefined) commitCheckFailed = true;
							else if (created) committed = true;
						}
					}
				}
				if (commitCheckFailed) {
					const unknownLine = `${wording} on ${model}: unable to verify commit status (git HEAD/rev-list check failed twice); stopping so a human can decide instead of switching company`;
					deps.note?.(`role-model ${spec.limitRoute.role ?? "child"}: ${unknownLine}`);
					state.error = `${state.error ?? "usage limit"}\n[xiegent] ${unknownLine}`;
					state.items.push({ type: "text", text: unknownLine });
					return state;
				}
			}
			if (readyTimeout) {
				const group = groupOf(model);
				if (!group) return state;
				// A table handover may have put only the new account, not its siblings, in chain.
				const route = spec.limitRoute;
				const table = route ? [...route.candidates, ...(route.fallback ?? [])].map((c) => c.model) : [];
				const sibling = [...table, ...chain].find((m) => m && !handoverClosed(m) && !unknownToPi(m) && groupOf(m) === group);
				if (!sibling) return state;
				chain = [sibling, ...chain.slice(idx + 1).filter((m) => m !== sibling)];
				next = 0;
			} else if (limit && spec.limitRoute) {
				const h = nextOnLimit({ candidates: spec.limitRoute.candidates, fallback: spec.limitRoute.fallback, current: model, committed, resting: handoverClosed, wording });
				// Managed diagnostics below use only masked model refs, not the raw refs in h.line.
				if (!identity) deps.note?.(`role-model ${spec.limitRoute.role ?? "child"}: ${h.line}`);
				if (!h.ok) {
					if (loginError) {
						state.error = loginError + (committed ? "; no same-company candidate after commit" : "");
						return state;
					}
					state.error = `${state.error ?? "usage limit"}\n[xiegent] ${h.line}`;
					state.items.push({ type: "text", text: h.line });
					return state;
				}
				chain = [h.model, ...chain.slice(idx + 1).filter((m) => m !== h.model)];
				next = 0;
				idx = 0;
				if (edited || committed) prompt = `${spec.prompt}\n\n${RESUME_NOTE}`;
				why = ` (${h.line})`;
			} else if (limit) {
				// Usage limit or refused key: switch to the next available model at once, even after edits, without using a retry.
				// No such model left: report the error (never retry a resting model).
				next = nextAvailable(idx + 1);
				if (next < 0) {
					if (loginError) state.error = loginError;
					return state;
				}
				if (edited) prompt = `${spec.prompt}\n\n${RESUME_NOTE}`;
			} else if (agyAttempt) {
				if (state.error?.startsWith("timed out")) return state;
				const route = spec.limitRoute;
				if (route) {
					const h = nextOnLimit({ candidates: route.candidates, fallback: route.fallback, current: model, committed, resting: (m) => handoverClosed(m) || unknownToPi(m) });
					if (!h.ok) {
						state.items.push({ type: "text", text: `role-model ${route.role ?? "child"}: non-limit failure on ${model}; ${committed ? "no same-company candidate after commit" : "no available candidate"}; stopping` });
						return state;
					}
					chain = [h.model, ...chain.slice(idx + 1).filter((m) => m !== h.model)];
					next = 0;
				} else {
					next = nextAvailable(idx + 1);
					if (next < 0) return state;
				}
				why = lowIndependenceWhy(model, chain[next]) ?? ` (agy; switching to ${maskModel(chain[next])})`;
			} else {
				if (state.error?.startsWith("timed out") || edited) return state;
				// The same model on the next account of its company: no retry is used (account rotation).
				const group = groupOf(model);
				const sibling = group === undefined ? -1 : nextAvailable(idx + 1);
				if (sibling >= 0 && groupOf(chain[sibling]) === group && !tried.has(chain[sibling])) {
					next = sibling;
					why = ` (same model on another account: ${maskModel(chain[sibling])})`;
				} else {
					if (attempt >= retries) return state;
					attempt++;
					const route = spec.limitRoute;
					if (route) {
						const h = nextOnLimit({ candidates: route.candidates, fallback: route.fallback, current: model, committed, resting: handoverClosed });
						const prefix = `role-model ${route.role ?? "child"}: non-limit failure on ${model}`;
						if (!h.ok) {
							state.items.push({ type: "text", text: `${prefix}; ${committed ? "no same-company candidate after commit" : "no available candidate"}; stopping` });
							return state;
						}
						const fallback = !route.candidates.some((c) => c.model === h.model);
						const line = `${prefix}; switching to ${h.model}${h.company ? ` (${h.company})` : ""}${fallback ? " (configured fallback)" : ""}${h.low ? " (low independence)" : ""}`;
						deps.note?.(line);
						why = ` (${line})`;
						chain = [h.model, ...chain.slice(idx + 1).filter((m) => m !== h.model)];
						next = 0;
					} else {
						// A retry goes to another entry: the next available one after this one, wrapping around, and the same model on
						// another account first. The failed entry runs again only when no other entry is available.
						const order = [...chain.keys()].slice(idx + 1).concat([...chain.keys()].slice(0, idx)).filter((i) => available(chain[i]));
						next = order.find((i) => group !== undefined && groupOf(chain[i]) === group) ?? order[0] ?? (available(chain[idx]) ? idx : -1);
						if (next < 0) return state;
					}
				}
			}
			if (readyTimeout || identity) {
				const line = `${terminal.reason} on ${state.model}; switching to ${maskModel(chain[next])}`;
				deps.note?.(`role-model ${spec.limitRoute?.role ?? "child"}: ${line}`);
				why = ` (${line})`;
			}
			state.failures++;
			why ??= limit ? ` (${limit === "quota" ? quotaWording(state.error) : limit === "refused" ? "key refused" : "access denied"}, switching model)` : "";
			state.items.push({ type: "text", text: `attempt ${state.failures} failed${why}: ${state.error ?? "error"}` });
			Object.assign(state, { status: "queued", error: undefined, limit: undefined, managedTerminal: undefined, endedAt: undefined, output: "" });
			idx = next;
			state.model = maskModel(chain[idx]); // show the model the next attempt will use
			onChange();
			// The backoff gives the same account (provider id) time to recover; a move to another account starts at once.
			if (!limit && !agyAttempt && !readyTimeout && chain[idx]?.split("/")[0] === account) await new Promise((r) => setTimeout(r, 1500 * attempt));
			if (signal?.aborted || isDone(state)) return state;
		}
	}
	return { runWithRetry };
}

const GIT_SHA_RE = /^[0-9a-f]{7,64}$/i;

/**
 * The commit `cwd`'s HEAD points at, or undefined when `cwd` is not a git repository, has no commit yet, or git cannot
 * run. Asynchronous and read-only (`rev-parse` takes no lock and never blocks the event loop).
 */
export function gitHeadOf(cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		try {
			execFile("git", ["rev-parse", "--verify", "-q", "HEAD"], { cwd, encoding: "utf8", timeout: 5000, windowsHide: true }, (error, stdout) => {
				if (error) {
					resolve(undefined);
					return;
				}
				const out = String(stdout ?? "").trim();
				resolve(GIT_SHA_RE.test(out) ? out : undefined);
			});
		} catch {
			resolve(undefined);
		}
	});
}

/**
 * Whether `after` contains at least one commit not reachable from `before` (`git rev-list --max-count=1 before..after`).
 * Asynchronous and read-only; returns undefined when git fails or either argument is not a commit SHA.
 */
export function gitHasNewCommits(cwd: string, before: string, after: string): Promise<boolean | undefined> {
	if (!GIT_SHA_RE.test(before) || !GIT_SHA_RE.test(after)) return Promise.resolve(undefined);
	return new Promise((resolve) => {
		try {
			execFile("git", ["rev-list", "--max-count=1", `${before}..${after}`], { cwd, encoding: "utf8", timeout: 5000, windowsHide: true }, (error, stdout) => {
				if (error) {
					resolve(undefined);
					return;
				}
				resolve(String(stdout ?? "").trim() !== "");
			});
		} catch {
			resolve(undefined);
		}
	});
}
