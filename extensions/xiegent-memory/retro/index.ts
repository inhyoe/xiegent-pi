/**
 * Xiegent retro: a user 지적 forces a retro before any fix.
 *
 * - Lead only (`PI_TASK_DEPTH` 0); off unless `XIEGENT_RETRO=on` or `xiegent-retro.json` `enabled: true` (non-empty `XIEGENT_RETRO` wins; `off`, `false`, `0` and `no` disable).
 * - `before_agent_start` judges each user prompt (Jev, 3 s cap, keyword
 *   fallback) and injects an invisible retro instruction on a 지적 (R1, R2).
 *   With a classifier the judgment runs in the background so the first model call does not wait for it
 *   (#177, docs/specs/2026-12-06-retro-async-classify-design.md): fixing tools and `memory` wait for it
 *   in `tool_call`, and the instruction goes in at the run's `agent_before_settle` (or, after an aborted
 *   run, the next `before_agent_start`). Without a classifier the keyword judgment stays synchronous.
 * - `tool_call` blocks edits, mutating bash, and implementer delegation while
 *   a retro is pending (R3); a successful `memory` save to notes/retro-*
 *   carrying all four items (문제/왜·원인/다음/원인 위치) releases it (R4). "회고 스킵" releases once (R5).
 * - Every judgment is logged to ~/.xiegent/retro-log.jsonl without the text (R5).
 * - Pure logic lives in retro.ts (no pi imports); this file only wires it to pi.
 * - Handlers never throw (fail-open).
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { classifyJev } from "../../shared/jev-fallback.ts";
import { isOff } from "../../shared/flags.ts";
import { isOrcaWorker, syncOrcaWorkerFromPrompt } from "../../shared/orca-worker.ts";
import { agreementNotice, bumpAgreement, extractRelatedRule, LEDGER_PROBLEM_NOTICE, linkRule, NOTE_UNLINKED } from "../agreements.ts";
import { appendConsentLog, consentState, findGenuineMsgId } from "../consent.ts";
import { memoryHome, noteKey, parseRules, readNote, readRules, type Scope } from "../store.ts";
import { redactText } from "../../shared/redact.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";
import {
	RETRO_ENV,
	RETRO_LOG,
	checkRelease,
	formatLogEntry,
	hashPrompt,
	isEligiblePrompt,
	isRetroEnabled,
	isSkipReply,
	jevVerdict,
	loadRetroConfig,
	matchesKeyword,
	retroInjection,
	retroNoteName,
	retroToolCall,
	RETRO_QUESTIONS,
	JEV_TIMEOUT_MS,
} from "./retro.ts";

/**
 * Normalizes a memory tool `scope` to match `extensions/xiegent-memory/index.ts`:
 * `"global"` stays `"global"`, `"project"` or omitted (`undefined`) resolves to
 * `"project"`, and any other value returns `undefined` (invalid scope).
 */
export function resolveNoteScope(scope: unknown): Scope | undefined {
	if (scope === "global") return "global";
	if (scope === "project" || scope === undefined) return "project";
	return undefined;
}

const MISSING_ITEM_LABEL: Readonly<Record<string, string>> = { "문제": "problem", "왜·원인": "why", "다음": "next", "원인 위치": "owner" };

const STALE_REPLACE_WARNING =
	"[retro-gate] Replacing a retro note that existed before this criticism does not count. Save a new retro for this criticism with action add to notes/retro-*.md (problem / why / next / owner / prescription & falsification).";

function resolveCwd(ctx: unknown): string {
	const cwdValue = (ctx as { cwd?: unknown } | null)?.cwd;
	return typeof cwdValue === "string" && cwdValue !== "" ? cwdValue : process.cwd();
}

/**
 * Resolves the body used to check release after a successful `memory replace`:
 * reads the stored note from disk (`readNote`), failing closed (`""`) on
 * invalid scopes or unexpected read errors when `old` or `scope` was supplied.
 * Preserves `rec.text` only when `readNote` fails with both `old` and `scope`
 * omitted (synthetic unit-test compatibility).
 */
export function resolveReplaceBody(rec: Record<string, unknown>, ctx: unknown): unknown {
	if (rec.action !== "replace") return rec.text;
	const noteName = retroNoteName(rec.target);
	if (!noteName) return rec.text;
	const scope = resolveNoteScope(rec.scope);
	if (!scope) return "";
	const cwd = resolveCwd(ctx);
	try {
		return readNote(memoryHome(), scope, cwd, noteName);
	} catch {
		return rec.old !== undefined || rec.scope !== undefined ? "" : rec.text;
	}
}

/**
 * One JSON line per judgment (never the prompt text); write errors are ignored.
 * The path is resolved here, at write time, not at import: a home set after the
 * module loaded (a test's tmpHome()) is the home the log lands in.
 */
export function resolveRetroStateDir(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string {
	const customDir = env.XIEGENT_STATE_DIR?.trim();
	const isAbs =
		Boolean(customDir) &&
		!customDir!.includes("\0") &&
		(platform === "win32" ? /^(?:[A-Za-z]:[\\/]|\\\\)/.test(customDir!) : path.posix.isAbsolute(customDir!));
	return isAbs ? customDir! : path.join(os.homedir(), ".xiegent");
}

function appendLog(entry: Record<string, unknown>): void {
	try {
		const logPath = path.join(resolveRetroStateDir(), RETRO_LOG);
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		fs.appendFileSync(logPath, `${formatLogEntry(entry as never)}\n`);
	} catch {
		/* logging is best-effort */
	}
}

/** Appends a text note to a tool result, the way xiegent-warden does. */
function withNote(event: { content?: unknown; structuredContent?: unknown }, text: string): unknown {
	const out: Record<string, unknown> = {
		content: [...((event.content as unknown[]) ?? []), { type: "text", text }],
	};
	if (event.structuredContent !== undefined) out.structuredContent = event.structuredContent;
	return out;
}

export default function xiegentRetro(pi: ExtensionAPI): void {
	if (taskDepth() !== 0) return;
	if (isOff(RETRO_ENV)) return;

	const config = loadRetroConfig();
	if (!isRetroEnabled(config)) return;
	let pending = false;
	let pendingMsgId: string | undefined;
	let linkableMsgId: string | undefined;
	let linkableNoteKey: string | undefined;
	// memory calls whose tool_call was allowed, by toolCallId: a retro counts
	// as saved only once the tool_result arrives without an error.
	const pendingMemory = new Map<string, unknown>();
	// Notes created by a successful `add` during the current pending retro.
	const pendingNotes = new Set<string>();
	let registry: unknown;
	// #177: the background judgment of the current prompt (one at a time: the next before_agent_start waits for it),
	// whether a 지적's instruction has not gone in yet, and whether this copy got session_shutdown (/reload or exit:
	// it then puts no instruction in).
	let classifying: Promise<void> | undefined;
	let injectionDue = false;
	let dead = false;

	const injectionMessage = () => ({ customType: "xiegent-retro", content: retroInjection(), display: false });

	/** Ends a pending retro (saved, skipped, or an Orca worker took over): nothing stays due either. */
	const clearPending = (): void => {
		pending = false;
		pendingNotes.clear();
		pendingMsgId = undefined;
		injectionDue = false;
	};

	pi.on("session_start", (_event: unknown, ctx: unknown) => {
		registry = (ctx as { modelRegistry?: unknown } | null)?.modelRegistry ?? registry;
	});

	pi.on("session_shutdown", () => {
		dead = true;
	});

	/**
	 * One judgment of a user prompt: Jev with the 3 s cap, keywords when Jev gives no answer. Logs it and, on a
	 * 지적, sets the pending state. Never throws.
	 */
	async function judgePrompt(prompt: string): Promise<boolean> {
		const started = Date.now();
		let pointed = false;
		let p: number | null = null;
		let via: "jev" | "keyword" = "keyword";
		if (registry) {
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				// The prompt goes to an external classifier: mask secrets first, then truncate.
				const res = await Promise.race([
					classifyJev(
						registry as never,
						{ state: redactText(prompt).slice(0, 4000), questions: RETRO_QUESTIONS },
						{ maxRetries: 0, timeoutMs: JEV_TIMEOUT_MS, signal: AbortSignal.timeout(JEV_TIMEOUT_MS) },
					),
					new Promise((resolve) => {
						timer = setTimeout(() => resolve(null), JEV_TIMEOUT_MS);
					}),
				]);
				if (res) {
					const v = jevVerdict(res);
					if (v.p !== null) {
						pointed = v.pointed;
						p = v.p;
						via = "jev";
					}
				}
			} catch {
				/* fall through to keywords */
			} finally {
				clearTimeout(timer);
			}
		}
		if (via === "keyword") pointed = matchesKeyword(prompt, config.keywords);
		appendLog({ t: new Date().toISOString(), hash: hashPrompt(prompt), p, via, ms: Date.now() - started });
		if (!pointed) return false;
		pending = true;
		pendingNotes.clear();
		pendingMsgId = isOff("XIEGENT_MEMORY_CONSENT") ? undefined : findGenuineMsgId(prompt);
		return true;
	}

	pi.on("before_agent_start", async (event, ctx) => {
		try {
			registry = (ctx as { modelRegistry?: unknown } | null)?.modelRegistry ?? registry;
			// One judgment at a time: a judgment still running here belongs to the previous prompt (its run was
			// aborted or ended before it), so its result is in the pending state before this prompt is looked at.
			const previous = classifying;
			if (previous) await previous;
			// A 지적 whose instruction did not go in (the run was aborted before agent_before_settle) goes in now,
			// unless this prompt ends the pending retro below. It is taken either way, so it never goes in twice.
			const due = pending && injectionDue && !dead;
			injectionDue = false;
			const prompt = typeof event.prompt === "string" ? event.prompt : "";
			if (syncOrcaWorkerFromPrompt(prompt)) {
				clearPending();
				return undefined;
			}
			const messageType = (event as { messageType?: unknown }).messageType;
			if (messageType === "user") {
				linkableMsgId = undefined;
				linkableNoteKey = undefined;
			}
			if (pending && isSkipReply(prompt)) {
				clearPending();
				return undefined;
			}
			if (pending) return due ? { message: injectionMessage() } : undefined;
			if (!isEligiblePrompt(prompt, typeof messageType === "string" ? messageType : undefined)) {
				return undefined;
			}
			if (!registry) {
				// No classifier: the keyword judgment is immediate, so the instruction goes in with this prompt.
				return (await judgePrompt(prompt)) ? { message: injectionMessage() } : undefined;
			}
			const judging: Promise<void> = judgePrompt(prompt)
				.then(
					(pointed) => {
						if (pointed) injectionDue = true;
					},
					() => undefined,
				)
				.finally(() => {
					if (classifying === judging) classifying = undefined;
				});
			classifying = judging;
			return undefined;
		} catch {
			return undefined;
		}
	});

	// #177: the instruction for a 지적 judged during this run goes in before the run settles, as a hidden message
	// with one continuation, so it never reaches the next run's queue. Entries other handlers proposed stay.
	pi.on("agent_before_settle", async (event: any) => {
		try {
			const current = classifying;
			if (current) await current;
			if (dead || !pending || !injectionDue) return undefined;
			injectionDue = false;
			const entries = Array.isArray(event?.entries) ? event.entries : [];
			return { entries: [...entries, { type: "custom_message", ...injectionMessage() }], continue: true };
		} catch {
			return undefined;
		}
	});

	pi.on("tool_call", (event, ctx) => {
		try {
			if (isOrcaWorker()) return undefined;
			const call = asShellToolCall(event.toolName, event.input ?? {}, ctx?.cwd);
			const input = call.input as Record<string, unknown>;
			const judge = (): { block: true; reason: string } | undefined => {
				try {
					if (event.toolName === "memory") pendingMemory.set(event.toolCallId, event.input ?? {});
					const v = retroToolCall(call.toolName, input, pending);
					return v ? { block: true, reason: v.reason } : undefined;
				} catch {
					return undefined;
				}
			};
			// #177: while the prompt is still being judged, a tool a pending retro would block, and `memory` (so a
			// save is checked against the pending state it belongs to), wait for the judgment. Others do not wait.
			const current = classifying;
			if (current && (event.toolName === "memory" || retroToolCall(call.toolName, input, true))) {
				return current.then(judge, judge);
			}
			return judge();
		} catch {
			return undefined;
		}
	});

	/** Corrupt-ledger warning: log plus ui.notify, once per session (§13.9). Never throws. */
	function ledgerProblem(home: string, ctx: unknown): void {
		try {
			const st = consentState();
			if (st.ledgerWarned) return;
			st.ledgerWarned = true;
			appendConsentLog(home, { t: new Date().toISOString(), d: "ledger-error" });
			const notify = (ctx as { ui?: { notify?: (m: string, level: string) => void } } | null)?.ui?.notify;
			notify?.(getUiLanguage() === "en"
				? "[xiegent-agreements] The recurrence ledger could not be read or updated. This count was skipped or restarted."
				: LEDGER_PROBLEM_NOTICE, "warning");
		} catch {
			/* the warning is best-effort */
		}
	}

	/**
	 * Counts a released retro against the one rules item its saved note
	 * names (관련 규칙 label), returning a note to append to the tool result
	 * or undefined. Runs after the memory write committed; the gate release
	 * (pending = false) happens first, so a ledger failure never re-blocks.
	 */
	async function agreementStep(
		event: { isError?: unknown },
		rec: Record<string, unknown>,
		released: boolean,
		wasPending: boolean,
		releaseMsgId: string | undefined,
		key: string | undefined,
		ctx: unknown,
	): Promise<string | undefined> {
		const action = typeof rec.action === "string" ? rec.action : "";
		const noteName = retroNoteName(rec.target);
		const scope = resolveNoteScope(rec.scope);
		if (event.isError === true || (action !== "add" && action !== "replace") || !noteName || !scope || key === undefined) {
			return undefined;
		}
		const usingLinkable = !released || !wasPending;
		if (usingLinkable && (linkableMsgId === undefined || key !== linkableNoteKey)) {
			return undefined;
		}
		const msgId = usingLinkable ? linkableMsgId : releaseMsgId;
		if (msgId === undefined) return undefined;
		const home = memoryHome();
		const cwd = resolveCwd(ctx);
		let noteText: string;
		try {
			noteText = readNote(home, scope, cwd, noteName);
		} catch {
			return undefined;
		}
		const related = extractRelatedRule(noteText);
		if (related.kind === "none") {
			linkableMsgId = msgId;
			linkableNoteKey = key;
			return undefined;
		}
		const items: { scope: Scope; item: string }[] = [];
		for (const s of ["global", "project"] as Scope[]) {
			const doc = parseRules(readRules(home, s, cwd));
			for (const item of [...doc.all, ...doc.coding, ...doc.review]) items.push({ scope: s, item });
		}
		const hit = linkRule(related.quote, items);
		if (!hit) {
			linkableMsgId = msgId;
			linkableNoteKey = key;
			return NOTE_UNLINKED;
		}
		let outcome;
		try {
			outcome = await bumpAgreement(home, hit.scope, cwd, hit.item, msgId);
		} catch {
			ledgerProblem(home, ctx);
			linkableMsgId = msgId;
			linkableNoteKey = key;
			return undefined;
		}
		if (outcome.corruptMoved) ledgerProblem(home, ctx);
		if (outcome.counted || outcome.alreadyCounted) {
			linkableMsgId = undefined;
			linkableNoteKey = undefined;
		} else {
			linkableMsgId = msgId;
			linkableNoteKey = key;
		}
		if (outcome.crossed) {
			const notice = agreementNotice(hit.item, "en");
			try {
				(ctx as { ui?: { notify?: (m: string, level: string) => void } } | null)?.ui?.notify?.(getUiLanguage() === "en" ? notice : agreementNotice(hit.item), "warning");
			} catch {
				/* the tool-result note still tells the lead */
			}
			return notice;
		}
		return undefined;
	}

	pi.on("tool_result", async (event, ctx) => {
		try {
			const input = pendingMemory.get(event.toolCallId);
			if (input === undefined) return undefined;
			pendingMemory.delete(event.toolCallId);
			if (event.toolName !== "memory") return undefined;
			const rec = (input ?? {}) as Record<string, unknown>;
			const action = typeof rec.action === "string" ? rec.action : "";
			const noteName = retroNoteName(rec.target);
			const scope = resolveNoteScope(rec.scope);
			const cwd = resolveCwd(ctx);
			// Only a saved add or replace needs the key: noteKey runs git, so read/search/remove/archive skip it.
			const key =
				event.isError !== true && (action === "add" || action === "replace") && noteName && scope
					? noteKey(memoryHome(), scope, cwd, noteName)
					: undefined;
			if (pending && event.isError !== true && action === "add" && key !== undefined) {
				pendingNotes.add(key);
			}
			const text =
				event.isError !== true && action === "replace"
					? resolveReplaceBody(rec, ctx)
					: rec.text;
			const check = checkRelease({ action: rec.action, target: rec.target, text, isError: event.isError === true });
			const staleReplace =
				pending && event.isError !== true && action === "replace" && check.released === true && (!key || !pendingNotes.has(key));
			const released = check.released === true && !staleReplace;
			if (staleReplace) {
				return withNote(event, STALE_REPLACE_WARNING);
			}
			let wasPending = false;
			let releaseMsgId: string | undefined;
			if (released) {
				wasPending = pending;
				releaseMsgId = wasPending ? pendingMsgId : undefined;
				clearPending();
			}
			if (!isOff("XIEGENT_MEMORY_CONSENT")) {
				const note = await agreementStep(event, rec, released, wasPending, releaseMsgId, key, ctx);
				if (note !== undefined) return withNote(event, note);
			}
			if (released) return undefined;
			if (!check.released && check.retro && check.missing.length > 0) {
				return withNote(
					event,
					`[retro-gate] Not accepted as a retro. Fill in the missing items (${check.missing.map(item => MISSING_ITEM_LABEL[item] ?? item).join(", ")}) in the body and save again to notes/retro-*.md (problem / why / next / owner / prescription & falsification).`,
				);
			}
			return undefined;
		} catch {
			return undefined;
		}
	});
}
