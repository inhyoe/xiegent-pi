/**
 * Reflection trigger and lifecycle (plans/memory.md, phase 2).
 *
 * Counts tool calls, starts one background Reflection at the configured
 * threshold or before compaction, and runs a manual one for /reflect.
 * All store/child/UI access goes through ReflectDeps so createReflector has
 * no runtime imports and can be tested with fakes.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { NEAR_CAP_BYTES, rulesTextBytes, type BatchResult, type Hashes, type Proposal, type Scope } from "./store.ts";
import { maskMemory, screenBatchTexts } from "./screen.ts";
import { capNotifyText, logSafeText } from "./child-text.ts";

/** One conversation message, already reduced to text by index.ts. */
export interface ConvMessage {
	role: "user" | "assistant" | "tool";
	text: string;
	isError?: boolean;
	/** Session tree entry id plus message-part position; never rendered into a child prompt. */
	entryKey?: string;
}

/** A ready conversation or a synchronous snapshot shared within one agent_settled event. */
export type SettledMessages = ConvMessage[] | (() => ConvMessage[]);

export type ConversationCursor = { length: number; anchor?: string; digest?: string };

function prefixDigest(messages: readonly ConvMessage[], length: number): string {
	const hash = createHash("sha256");
	for (let i = 0; i < length; i++) {
		const { role, text, isError } = messages[i];
		hash.update(JSON.stringify([role, text, Boolean(isError)]));
	}
	return hash.digest("hex");
}

/** For hosts without entry ids, compare the actual prefix without retaining its text. */
export function conversationCursor(messages: readonly ConvMessage[]): ConversationCursor {
	const length = messages.length;
	const anchor = messages[length - 1]?.entryKey;
	return anchor === undefined ? { length, digest: prefixDigest(messages, length) } : { length, anchor };
}

export function conversationStart(messages: readonly ConvMessage[], cursor?: ConversationCursor): number {
	if (!cursor?.length) return 0;
	if (cursor.anchor !== undefined) {
		if (messages[cursor.length - 1]?.entryKey === cursor.anchor) return cursor.length;
		// Compaction can drop the prefix but leave this last consumed entry in the branch.
		return messages.findIndex((m) => m.entryKey === cursor.anchor) + 1;
	}
	return messages.length >= cursor.length && prefixDigest(messages, cursor.length) === cursor.digest ? cursor.length : 0;
}

export function firstConversationKey(message: ConvMessage): string {
	return message.entryKey === undefined ? `text:${prefixDigest([message], 1)}` : `entry:${message.entryKey}`;
}

export interface ReflectionInput {
	/** Masked conversation since the last Reflection, at most 64 KB (the newest part is kept). */
	conversation: string;
	rules: { global: string; project: string };
	/** Rule sizes measured against the cap before masking. */
	rulesBytes?: Record<Scope, number>;
	/** One line per note: "<scope>/notes/<name>.md: <description>", at most 40 lines. */
	notes: string[];
	/** Scopes whose rules exceed 80% of the 16,000-byte cap: the child should also merge and clean up there. */
	nearCap: Scope[];
	lastError?: string;
}

const textOf = (content: unknown): string =>
	typeof content === "string"
		? content
		: Array.isArray(content)
			? content
					.filter((p: any) => p?.type === "text")
					.map((p: any) => String(p.text ?? ""))
					.join("\n")
			: "";

// Keep structured evidence out of the rendered conversation and the shared wiki snapshot's serialized shape.
const lookupTools = new Set(["read", "grep", "find", "ls", "ffgrep", "fffind", "mcp__csearch__semantic_search"]);
const toolEvidence = new WeakMap<ConvMessage, { kind: "call" | "success"; name: string; id: string }>();
const unsafeForDeferral = new WeakSet<ConvMessage>();

function locationQuestion(text: string): boolean {
	const english = /^where is (?:the )?(file |function |class )?(`?)([\w./-]+)\2( defined| located| implemented)?\??$/i.exec(text);
	if (english) {
		const [, kind, quote, target, suffix] = english;
		if (!/\w/.test(target) || /^(?:it|this|that)$/i.test(target)) return false;
		return Boolean(kind || quote || /[A-Z_./\d-]/.test(target) || /^ (defined|implemented)$/i.test(suffix));
	}
	const korean = /^(?:설정 파일|(`?)[\w./-]+\1(?: (?:파일|함수|클래스))?)(?:은|는|이|가)? (.+?)\??$/.exec(text);
	if (!korean) return false;
	return /^(?:위치가 )?어디(?:야|인가요|에? ?(?:정의(?:돼|되어) ?)?(?:있어|있나요|있지))?$/.test(korean[2])
		|| /^위치(?: 알려 ?(?:줘|주세요))?$/.test(korean[2]);
}

function lookupOnly(messages: ConvMessage[]): boolean {
	const pending = new Map<string, string>();
	const seen = new Set<string>();
	let answered = false;
	for (const [index, message] of messages.entries()) {
		if (unsafeForDeferral.has(message)) return false;
		if (message.role === "user") {
			if (pending.size || (index > 0 && !answered) || !locationQuestion(message.text)) return false;
			answered = false;
			continue;
		}
		if (message.role === "assistant") {
			if (!answered || !/^(`?)[\w./-]+\.\w+(?::\d+)?\1\.?$/.test(message.text)) return false;
			continue;
		}
		const tool = toolEvidence.get(message);
		if (!tool || typeof tool.id !== "string" || !tool.id.trim() || !lookupTools.has(tool.name)) return false;
		if (tool.kind === "call") {
			if (seen.has(tool.id)) return false;
			seen.add(tool.id);
			pending.set(tool.id, tool.name);
		} else {
			if (pending.get(tool.id) !== tool.name) return false;
			pending.delete(tool.id);
			answered = true;
		}
	}
	return messages[0]?.role === "user" && answered && pending.size === 0;
}

/** Session entries to the plain conversation Reflection reads: user and assistant text, tool calls, and tool results (errors longer). */
export function toConversation(entries: readonly any[]): ConvMessage[] {
	const out: ConvMessage[] = [];
	// A command or aborted response can have no rendered part. Flag the next part, or the tail.
	let unsafe = false;
	for (const e of entries) {
		if (e?.type !== "message") continue;
		const m = e.message;
		let part = 0;
		const push = (message: ConvMessage): ConvMessage => {
			if (typeof e.id === "string" && e.id !== "") message.entryKey = `${e.id}:${part++}`;
			if (unsafe) unsafeForDeferral.add(message);
			unsafe = false;
			out.push(message);
			return message;
		};
		if (m?.role === "user") {
			const t = textOf(m.content).trim();
			if (!t || (Array.isArray(m.content) && m.content.some((p: { type?: unknown } | null) => p?.type !== "text"))) unsafe = true;
			if (t) push({ role: "user", text: t });
		} else if (m?.role === "assistant") {
			if (m.stopReason && m.stopReason !== "stop" && m.stopReason !== "toolUse") unsafe = true;
			const t = textOf(m.content).trim();
			if (t) push({ role: "assistant", text: t });
			for (const p of Array.isArray(m.content) ? m.content : []) {
				// Mask whole, then cut: a cut first can drop a key's END marker and leave its body unmatched.
				if (p?.type !== "toolCall") continue;
				const call = push({ role: "tool", text: `call ${p.name} ${maskMemory(JSON.stringify(p.arguments ?? {})).slice(0, 200)}` });
				toolEvidence.set(call, { kind: "call", name: p.name, id: p.id });
			}
		} else if (m?.role === "toolResult") {
			const t = maskMemory(textOf(m.content));
			const result = push({ role: "tool", text: `${m.toolName} ${m.isError ? "error" : "result"}: ${t.slice(0, m.isError ? 1000 : 200)}`, isError: Boolean(m.isError) });
			if (m.isError === false) toolEvidence.set(result, { kind: "success", name: m.toolName, id: m.toolCallId });
		} else {
			unsafe = true;
		}
	}
	if (unsafe && out.length) unsafeForDeferral.add(out[out.length - 1]);
	return out;
}

/** What createReflector needs; index.ts binds these to the store, the child runner, and the UI. */
export interface ReflectDeps {
	buildPrompt(input: ReflectionInput): string;
	/** Runs the child; resolves with its final answer text; rejects on error or timeout; rejects soon after `signal` aborts. */
	run(prompt: string, signal: AbortSignal): Promise<string>;
	parse(text: string): Proposal[];
	/** Masking for text sent to the child (redact() shapes and credential assignments). */
	mask(text: string): string;
	readRules(scope: Scope): string;
	listNotes(): { scope: Scope; name: string; description: string }[];
	relPath(scope: Scope, target: string): string;
	hashes(rels: string[]): Hashes;
	/** One transaction; rejects (writing nothing) on any invalid item or any hash mismatch with `expect`. */
	applyBatch(items: Proposal[], expect: Hashes, message: string): Promise<BatchResult>;
	/** One display line for the user (no model turn). */
	notify(line: string): void;
	/** Appends one JSON line to the reflection log; skipped triggers write nothing. */
	appendLog?(line: string): void;
	onDeferred?(): void;
	/** Wait for a running tidy before draining a saved pre-compaction snapshot. */
	waitBeforeCompact?(): Promise<void>;
	/** Local diagnostic log (JSONL): one line per failed run with the whole masked error, never sent to the UI. Skipped when unset. */
	diagnosticLogFile?: string;
	/** Memory repo path, for the notify line's `git -C <home> show` hint. */
	home: string;
}

/** Which entry point started a run; it names the run in the reflection log. */
export type ReflectTrigger = "settled" | "compact" | "manual";

const DEFAULT_MAX_INPUT_BYTES = 65536;

function prefixOf(m: ConvMessage): string {
	if (m.role === "user") return "[user]";
	if (m.role === "assistant") return "[assistant]";
	return m.isError ? "[tool error]" : "[tool]";
}

function groupOf(p: Proposal): string {
	if (p.target.startsWith("rules:")) return `${p.scope}/${p.target.slice("rules:".length)}`;
	if (p.target.startsWith("notes/")) return `${p.scope}/notes`;
	return `${p.scope}/${p.target}`;
}

function summaryLine(proposals: Proposal[], home: string): string {
	const counts = new Map<string, number>();
	for (const p of proposals) {
		const sym = p.action === "add" ? "+" : p.action === "replace" ? "~" : "-";
		const key = `${sym} ${groupOf(p)}`;
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	const parts: string[] = [];
	for (const [key, n] of counts) {
		parts.push(`${key[0]}${n} ${key.slice(2)}`);
	}
	return `memory: ${parts.join(", ")} (git -C ${home} show)`;
}

function errorMessage(e: unknown): string {
	return e instanceof Error ? e.message : String(e);
}

/** Local diagnostic log name; lives beside reflection-log.jsonl. */
export const REFLECTION_DIAGNOSTIC_LOG = "reflection-diagnostic.jsonl";
const DIAG_FILE_MAX_BYTES = 256 * 1024;

/**
 * Appends one failed run to the diagnostic log. `maskedError` masks the whole
 * message before any cut; the line stays under 16 KB and the file under
 * DIAG_FILE_MAX_BYTES (oldest lines dropped). Never throws.
 */
function appendDiagnostic(file: string, t: string, trigger: ReflectTrigger, maskedError: () => string): void {
	try {
		// eslint-disable-next-line no-control-regex
		const flat = maskedError().replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, " ");
		// 5,000 UTF-16 units are at most 15,000 UTF-8 bytes, leaving room for the JSON frame (16 KB line cap).
		const line = `${JSON.stringify({ t, trigger, error: flat.slice(0, 5000) })}\n`;
		fs.mkdirSync(path.dirname(file), { recursive: true });
		fs.appendFileSync(file, line, { mode: 0o600 });
		if (fs.statSync(file).size > DIAG_FILE_MAX_BYTES) {
			const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean);
			let size = lines.reduce((n, l) => n + Buffer.byteLength(l) + 1, 0);
			while (size > DIAG_FILE_MAX_BYTES && lines.length > 1) size -= Buffer.byteLength(lines.shift() as string) + 1;
			fs.writeFileSync(file, `${lines.join("\n")}\n`, { mode: 0o600 });
		}
	} catch {
		/* diagnostics are best-effort */
	}
}

/**
 * The logged view of the proposals: scope, target, action and reason only.
 * Conversation text and the `text` / `old` payloads never reach the log.
 */
function logProposals(proposals: Proposal[], mask: (text: string) => string): Record<string, unknown>[] {
	return proposals.map((p) => {
		const out: Record<string, unknown> = { scope: p.scope, target: p.target, action: p.action };
		// Mask whole, then cut: a cut first can drop a key's END marker and leave its body unmatched.
		if (typeof p.reason === "string") out.reason = capNotifyText(mask(p.reason), 200);
		return out;
	});
}

export interface Reflector {
	onToolCall(): void;
	onSettled(messages: SettledMessages): void;
	onBeforeCompact(messages: ConvMessage[]): void;
	reflectNow(messages: ConvMessage[]): Promise<string>;
	resetConversation(): void;
	shutdown(): void;
	/** True for the whole execute span (model run through apply), not just the model call. */
	readonly running: boolean;
	/** Resolves at once when idle; otherwise when the current run finishes. */
	whenIdle(): Promise<void>;
}

export function createReflector(
	deps: ReflectDeps,
	opts: { everyToolCalls: number; maxInputBytes?: number; selective?: boolean },
): Reflector {
	let toolCalls = 0;
	let consumed: ConversationCursor | undefined;
	let isRunning = false;
	let drainingCompact = false;
	let pendingCompact: ConvMessage[] | undefined;
	const busy = () => isRunning || drainingCompact;
	let shut = false;
	let controller: AbortController | null = null;
	let idleWaiters: (() => void)[] = [];
	// A failing automatic run rolls consumed back, so the same failure repeats on
	// every trigger; the same line is only shown once until a run succeeds.
	let lastFailureLine: string | undefined;
	let lastError: string | undefined;
	const maxBytes = opts.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;

	function finishIdle(): void {
		if (busy()) return;
		const waiters = idleWaiters;
		idleWaiters = [];
		for (const resolve of waiters) resolve();
	}

	async function drainCompact(): Promise<void> {
		if (shut || busy() || pendingCompact === undefined) return;
		drainingCompact = true;
		try {
			while (!shut && pendingCompact !== undefined) {
				if (deps.waitBeforeCompact) await deps.waitBeforeCompact();
				const next = pendingCompact;
				pendingCompact = undefined;
				if (next === undefined || shut) break;
				await execute(next, "compact");
			}
		} finally {
			drainingCompact = false;
			finishIdle();
		}
	}

	async function execute(messages: ConvMessage[], trigger: ReflectTrigger): Promise<string | undefined> {
		const isManual = trigger === "manual";
		if (shut || isRunning || (isManual && drainingCompact)) {
			if (isManual) {
				const line = "memory: nothing new";
				deps.notify(line);
				return line;
			}
			return undefined;
		}
		const start = conversationStart(messages, consumed);
		const fresh = messages.slice(start);
		if (fresh.length === 0) {
			if (isManual) {
				// A shown "nothing new" breaks a run of identical failure lines.
				lastFailureLine = undefined;
				const line = "memory: nothing new";
				deps.notify(line);
				return line;
			}
			return undefined;
		}
		// A failed manual or compact save still needs a retry, even for a pure lookup.
		if (trigger === "settled" && opts.selective !== false && lastFailureLine === undefined && lookupOnly(fresh)) {
			toolCalls = 0;
			try {
				deps.onDeferred?.();
			} catch {
				/* Recording a deferral is best-effort. */
			}
			return undefined;
		}
		// Advance only after the run finishes without a failure, so a failed
		// send or save retries the same messages on the next trigger.
		const prevConsumed = consumed;
		// One timestamp per run, shared by the log line written when it ends.
		const t = new Date(Date.now()).toISOString();
		// The log is best-effort: a throwing (or missing) writer must not change
		// the outcome, the notify line, the return value, or consumed.
		const log = (build: () => Record<string, unknown>): void => {
			try {
				deps.appendLog?.(JSON.stringify(build()));
			} catch {
				/* logging must not fail the run */
			}
		};
		// Proposals the parser produced: the failure line reports them when the batch, not the parse, failed.
		let parsed: Proposal[] | null = null;
		toolCalls = 0;
		isRunning = true;
		const ac = new AbortController();
		controller = ac;
		const signal = ac.signal;
		try {
			const lines = fresh.map((m) => `${prefixOf(m)} ${deps.mask(m.text)}`);
			let conversation = lines.join("\n");
			if (Buffer.byteLength(conversation, "utf8") > maxBytes) {
				const buf = Buffer.from(conversation, "utf8");
				conversation = buf.subarray(buf.length - maxBytes).toString("utf8");
			}
			const globalRules = deps.readRules("global");
			const projectRules = deps.readRules("project");
			const listed = deps.listNotes();
			const slice = listed.slice(0, 40);
			const notes = slice.map((n) => deps.mask(`${n.scope}/notes/${n.name}: ${n.description}`));
			const rulesBytes = { global: rulesTextBytes(globalRules), project: rulesTextBytes(projectRules) };
			const nearCap = (["global", "project"] as const).filter((scope) => rulesBytes[scope] > NEAR_CAP_BYTES);
			const rels: string[] = [
				deps.relPath("global", "rules:all"),
				deps.relPath("project", "rules:all"),
				...slice.map((n) => deps.relPath(n.scope, `notes/${n.name}`)),
			];
			const expect: Hashes = deps.hashes(rels);
			// Everything sent to the child is masked; the hashes above stay based on the original file bytes.
			const input: ReflectionInput = {
				conversation,
				rules: { global: deps.mask(globalRules), project: deps.mask(projectRules) },
				rulesBytes,
				notes,
				nearCap,
				lastError,
			};
			const prompt = deps.buildPrompt(input);
			let text: string;
			try {
				text = await deps.run(prompt, signal);
			} catch (e: unknown) {
				if (signal.aborted || shut) return undefined;
				throw e;
			}
			if (signal.aborted || shut) return undefined;
			let proposals: Proposal[];
			try {
				proposals = deps.parse(text);
			} catch (e: unknown) {
				if (signal.aborted || shut) return undefined;
				throw e;
			}
			if (signal.aborted || shut) return undefined;
			if (!proposals || proposals.length === 0) {
				consumed = conversationCursor(messages);
				lastFailureLine = undefined;
				lastError = undefined;
				const line = "memory: nothing new";
				deps.notify(line);
				log(() => ({ t, trigger, proposals: [], applied: 0 }));
				return line;
			}
			parsed = proposals;
			// The store's own screen, on the original text (not the masked one). The store keeps its final check.
			const all = proposals;
			proposals = all.filter((p) => screenBatchTexts([p.text ?? ""]).ok);
			const dropped = all.length - proposals.length;
			if (dropped > 0) {
				// Targets only: the text never reaches the log.
				const droppedTargets = all.filter((p) => !proposals.includes(p)).map((p) => ({ scope: p.scope, target: p.target }));
				log(() => ({ t, trigger, secretScreenDropped: droppedTargets }));
			}
			if (proposals.length === 0) {
				consumed = conversationCursor(messages);
				lastFailureLine = undefined;
				lastError = undefined;
				const line = `memory: 비밀값 의심으로 ${dropped}건 제외, 저장할 제안 없음`;
				deps.notify(line);
				log(() => ({ t, trigger, proposals: logProposals(all, deps.mask), applied: 0 }));
				return line;
			}
			let batch: BatchResult;
			const message = `reflection: ${proposals.length} changes`;
			try {
				try {
					batch = await deps.applyBatch(proposals, expect, message);
				} catch (e: unknown) {
					if (signal.aborted || shut || !/stale (memory )?snapshot/i.test(errorMessage(e))) throw e;
					// Another session changed a file while the model ran: re-hash and save the same proposals once.
					batch = await deps.applyBatch(proposals, deps.hashes(rels), message);
				}
			} catch (e: unknown) {
				if (signal.aborted || shut) return undefined;
				throw e;
			}
			if (signal.aborted || shut) return undefined;
			consumed = conversationCursor(messages);
			lastFailureLine = undefined;
			lastError = undefined;
			const line = summaryLine(proposals, deps.home) + (dropped > 0 ? ` · 비밀값 의심으로 ${dropped}건 제외` : "");
			deps.notify(line);
			log(() => ({ t, trigger, proposals: logProposals(proposals, deps.mask), applied: batch.files.length }));
			return line;
		} catch (e: unknown) {
			if (signal.aborted || shut) return undefined;
			consumed = prevConsumed;
			// Mask the whole error before either cut so a secret straddling the cap cannot leak a prefix.
			const maskedError = deps.mask(errorMessage(e));
			const line = `memory: reflection failed: ${capNotifyText(maskedError)}`;
			if (isManual || line !== lastFailureLine) deps.notify(line);
			lastFailureLine = line;
			const reason = logSafeText(maskedError);
			lastError = reason;
			log(() => ({ t, trigger, proposals: parsed ? logProposals(parsed, deps.mask) : [], applied: 0, error: reason }));
			if (deps.diagnosticLogFile) appendDiagnostic(deps.diagnosticLogFile, t, trigger, () => maskedError);
			return line;
		} finally {
			isRunning = false;
			if (controller === ac) controller = null;
			void drainCompact().catch(() => {});
			finishIdle();
		}
	}

	return {
		onToolCall(): void {
			toolCalls += 1;
		},
		onSettled(messages: SettledMessages): void {
			if (shut || busy()) return;
			if (toolCalls < opts.everyToolCalls) return;
			void execute(typeof messages === "function" ? messages() : messages, "settled").catch(() => {});
		},
		onBeforeCompact(messages: ConvMessage[]): void {
			if (shut) return;
			pendingCompact = messages.slice(); // newest full snapshot wins; never follow the live branch
			void drainCompact().catch(() => {});
		},
		async reflectNow(messages: ConvMessage[]): Promise<string> {
			const line = await execute(messages, "manual");
			// Aborted mid-run notifies nothing; still resolve with a line.
			if (line !== undefined) return line;
			return "memory: nothing new";
		},
		resetConversation(): void {
			controller?.abort();
			toolCalls = 0;
			consumed = undefined;
			pendingCompact = undefined;
			lastFailureLine = undefined;
			shut = false;
		},
		shutdown(): void {
			shut = true;
			pendingCompact = undefined;
			try {
				controller?.abort();
			} catch {
				/* abort must not throw */
			}
		},
		get running(): boolean {
			return busy();
		},
		whenIdle(): Promise<void> {
			if (!busy()) return Promise.resolve();
			return new Promise((resolve) => idleWaiters.push(resolve));
		},
	};
}
