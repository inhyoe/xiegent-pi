/**
 * session_search: read-only keyword search over past pi session transcripts.
 *
 * Sessions live at <agent dir>/sessions/<encoded-cwd>/<ISO>_<uuid>.jsonl, one JSON
 * event per line. Only user and assistant text parts are indexed; thinking, tool
 * calls and tool results are skipped. Ranking reuses bm25.ts (Korean 2-char grams),
 * and snippets go through the shared redactor so a hit never prints a secret.
 *
 * Inputs that can be wrong are handled, not trusted:
 * - malformed or partial lines are counted and skipped, each line once;
 * - each message is masked once as a whole before it is cut into bounded window
 *   chunks, so a secret straddling a window boundary is still masked;
 * - text is indexed in bounded window chunks read to the end of the file, so a
 *   huge leading message never hides later content;
 * - when the indexing budget cuts a session short, the coverage line says
 *   `truncated N sessions` instead of claiming the session was read whole;
 * - files over MAX_FILE_BYTES are skipped and counted;
 * - only the MAX_FILES most recent file names are scanned; everything else counts
 *   as skipped so `scanned N of M` reports the real coverage;
 * - a missing sessions root returns "no sessions".
 *
 * The session root is a function argument (no env var seam) so tests can point at
 * a fixture directory.
 */
import { type ChildProcess, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import { DEFAULT_CSEARCH_SCRIPT as SHARED_DEFAULT_CSEARCH_SCRIPT, resolveCsearchScriptPath } from "../shared/csearch-script.ts";
import { redactText } from "../shared/redact.ts";
import { rank, tokenize } from "./bm25.ts";

export const MAX_FILES = 300;
export const MAX_FILE_BYTES = 50 * 1024 * 1024;
export const DEFAULT_LIMIT = 5;
export const MAX_LIMIT = 20;

/** Longest text fragment indexed as one BM25 document, so one huge message cannot exhaust memory. */
const MAX_CHUNK_CHARS = 20_000;
/** Characters repeated from the end of one window at the start of the next, so a boundary token stays whole. */
const WINDOW_OVERLAP = 64;
/** Indexed characters per session before the rest is dropped and reported as truncated. */
export const MAX_SESSION_CHARS = 400_000;
/** Indexed characters per search, so many large transcripts cannot exhaust memory. */
const MAX_TOTAL_CHARS = 4_000_000;
const SNIPPET_CHARS = 300;
/** Characters of context kept before the match inside the snippet window. */
const SNIPPET_LEAD = 100;

export type SessionScope = "project" | "all";

export interface SearchOptions {
	/** Sessions root directory (normally <agent dir>/sessions). */
	root: string;
	query: string;
	/** "project" (default): sessions whose header cwd equals `cwd`; "all": every session. */
	scope?: SessionScope;
	/** Hits to return, default DEFAULT_LIMIT, clamped to MAX_LIMIT. */
	limit?: number;
	/** Current working directory used by the project scope. */
	cwd?: string;
	/** Current session file, excluded from the results (e.g. the one being written). */
	excludeFile?: string;
	/** `YYYY-MM-DD` or `YYYY-MM-DD..YYYY-MM-DD` (local dates, at most 31 days): keep sessions started in that range. */
	date?: string;
}

type Role = "user" | "assistant";

interface Doc {
	id: string;
	text: string;
	file: string;
	role: Role;
	/** Ordinal of the source message in its file, so overlapping windows of one message count once. */
	msg: number;
}

interface Chunk {
	role: Role;
	text: string;
	msg: number;
}

interface Scan {
	chunks: Chunk[];
	badLines: number;
	/** Characters indexed; the caller subtracts them from its total budget. */
	used: number;
	/** True when `budget` cut the file short. */
	truncated: boolean;
}

/** Case- and separator-insensitive path/cwd key ("C:\\a\\b\\" == "c:/a/b"). */
function normPath(p: string): string {
	return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/** Every *.jsonl file directly under `root` or one level down, newest name first. */
function listSessionFiles(root: string): string[] {
	let top: fs.Dirent[];
	try {
		top = fs.readdirSync(root, { withFileTypes: true });
	} catch {
		return [];
	}
	const out: string[] = [];
	const collect = (dir: string): void => {
		let names: string[];
		try {
			names = fs.readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) if (name.endsWith(".jsonl")) out.push(path.join(dir, name));
	};
	collect(root);
	for (const entry of top) if (entry.isDirectory()) collect(path.join(root, entry.name));
	const base = (f: string): string => path.basename(f);
	out.sort((a, b) => (base(a) < base(b) ? 1 : base(a) > base(b) ? -1 : 0));
	return out;
}

interface Header {
	cwd?: string;
	bad: boolean;
}

/** Read just the first line (the session header) without loading the whole file. */
async function readHeader(file: string): Promise<Header> {
	let fh: fs.promises.FileHandle | undefined;
	try {
		fh = await fs.promises.open(file, "r");
		const buf = Buffer.alloc(8192);
		const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
		const nl = buf.subarray(0, bytesRead).indexOf(10);
		if (nl < 0) return { bad: true };
		const line = buf.subarray(0, nl).toString("utf8").trim();
		if (!line) return { bad: true };
		const header: unknown = JSON.parse(line);
		if (!header || typeof header !== "object") return { bad: true };
		const rec = header as { type?: unknown; cwd?: unknown };
		if (rec.type !== "session") return { bad: true };
		return { cwd: typeof rec.cwd === "string" ? rec.cwd : undefined, bad: false };
	} catch {
		return { bad: true };
	} finally {
		await fh?.close().catch(() => {});
	}
}

/** Text parts of a message content value; thinking parts, tool calls and results are dropped. */
function textParts(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const out: string[] = [];
	for (const raw of content) {
		if (!raw || typeof raw !== "object") continue;
		const part = raw as { type?: unknown; text?: unknown };
		if (part.type === "text" && typeof part.text === "string") out.push(part.text);
	}
	return out.join("\n");
}

/**
 * Split one message body into windows of at most MAX_CHUNK_CHARS, at a word break when
 * possible. Consecutive windows overlap by WINDOW_OVERLAP characters so a token that
 * straddles a boundary (delimiter-free text has no good cut point) is whole in one of
 * them; callers must collapse hits from different windows of the same message.
 */
function textWindows(text: string): string[] {
	if (text.length <= MAX_CHUNK_CHARS) return [text];
	const out: string[] = [];
	let start = 0;
	while (start < text.length) {
		let end = Math.min(text.length, start + MAX_CHUNK_CHARS);
		if (end < text.length) {
			const nl = text.lastIndexOf("\n", end);
			const cut = nl > start ? nl : text.lastIndexOf(" ", end);
			if (cut > start + WINDOW_OVERLAP) end = cut;
		}
		out.push(text.slice(start, end));
		if (end >= text.length) break;
		start = end - WINDOW_OVERLAP;
	}
	return out;
}

/**
 * Stream one session file to the end, collecting user and assistant text as bounded
 * chunks. The first line is the session header: readHeader owns its verdict, so an
 * unusable header line is counted as bad in exactly one place. Indexing stops once
 * `budget` characters are collected, and that is reported as a truncation.
 */
async function scanFile(file: string, budget: number): Promise<Scan> {
	const chunks: Chunk[] = [];
	let badLines = 0;
	let used = 0;
	let truncated = false;
	let atHeader = true;
	let msgCount = 0;
	const input = fs.createReadStream(file, { encoding: "utf8" });
	const rl = readline.createInterface({ input, crlfDelay: Infinity });
	readLines: for await (const line of rl) {
		if (atHeader) {
			atHeader = false;
			continue;
		}
		const trimmed = line.trim();
		if (!trimmed) continue;
		let event: unknown;
		try {
			event = JSON.parse(trimmed);
		} catch {
			badLines += 1;
			continue;
		}
		if (!event || typeof event !== "object") continue;
		const rec = event as { type?: unknown; message?: { role?: unknown; content?: unknown } };
		if (rec.type !== "message" || !rec.message) continue;
		const role = rec.message.role;
		if (role !== "user" && role !== "assistant") continue;
		const text = textParts(rec.message.content).trim();
		if (!text) continue;
		// Mask the message whole, before any cutting: masking per window lets a secret
		// that straddles a window boundary keep its marker and payload apart, so the
		// pattern no longer matches and the payload leaks. Masking may change length.
		const masked = redactText(text);
		const msgIndex = msgCount++;
		for (const window of textWindows(masked)) {
			if (used + window.length > budget) {
				truncated = true;
				rl.close();
				input.destroy();
				break readLines;
			}
			chunks.push({ role, text: window, msg: msgIndex });
			used += window.length;
		}
	}
	return { chunks, badLines, used, truncated };
}

/** ~SNIPPET_CHARS around the best match, masked again, with a one-line flatten. */
function snippetFor(text: string, query: string): string {
	const lower = text.toLowerCase();
	const tokens = [...new Set(tokenize(query))].sort((a, b) => b.length - a.length);
	let idx = -1;
	let bestLen = 0;
	for (const token of tokens) {
		const at = lower.indexOf(token);
		if (at < 0) continue;
		// Longest matching token wins; ties keep the earlier position.
		if (token.length > bestLen || (token.length === bestLen && (idx < 0 || at < idx))) {
			bestLen = token.length;
			idx = at;
		}
	}
	const start = idx < 0 ? 0 : Math.max(0, idx - SNIPPET_LEAD);
	const end = Math.min(text.length, start + SNIPPET_CHARS + SNIPPET_LEAD);
	// Defense in depth: the window is already masked, so this only re-checks the cut part.
	const flat = redactText(text.slice(start, end)).replace(/\s+/g, " ").trim();
	const body = flat.length > SNIPPET_CHARS ? flat.slice(0, SNIPPET_CHARS) : flat;
	const lead = start > 0 ? "…" : "";
	const tail = flat.length > SNIPPET_CHARS || end < text.length ? "…" : "";
	return `${lead}${body}${tail}`;
}

interface DateRange {
	start: string;
	end: string;
}

const pad2 = (n: number): string => String(n).padStart(2, "0");
const localDateStr = (d: Date): string => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
const localDateTimeStr = (d: Date): string => `${localDateStr(d)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;

/** One `YYYY-MM-DD` part as a UTC day number, or undefined when malformed or not a real calendar day. */
function dayNumber(part: string): number | undefined {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(part);
	if (!m) return undefined;
	const y = Number(m[1]);
	const mo = Number(m[2]);
	const d = Number(m[3]);
	const at = new Date(Date.UTC(y, mo - 1, d));
	if (at.getUTCFullYear() !== y || at.getUTCMonth() !== mo - 1 || at.getUTCDate() !== d) return undefined;
	return Date.UTC(y, mo - 1, d) / 86_400_000;
}

/** Parse the `date` option; an error string is returned (not thrown) like the empty-query answer. */
function parseDateRange(date: string): DateRange | string {
	const parts = date.trim().split("..");
	const bad = `session_search: bad date ${JSON.stringify(date)} (want YYYY-MM-DD or YYYY-MM-DD..YYYY-MM-DD, at most 31 days)`;
	if (parts.length < 1 || parts.length > 2) return bad;
	const start = dayNumber(parts[0]);
	const end = dayNumber(parts[parts.length - 1]);
	if (start === undefined || end === undefined || end < start || end - start > 30) return bad;
	return { start: parts[0], end: parts[parts.length - 1] };
}

/** Start instant from an `<ISO with dashes>_<uuid>.jsonl` file name, or undefined for other names. */
function fileStartedAt(file: string): Date | undefined {
	const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/.exec(path.basename(file));
	if (!m) return undefined;
	return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]), Number(m[7])));
}

function inDateRange(file: string, range: DateRange): boolean {
	const started = fileStartedAt(file);
	if (!started) return false;
	const local = localDateStr(started);
	return local >= range.start && local <= range.end;
}

/** First real user message within the file's first 256KB, masked whole before cutting; marker turns are skipped. */
async function firstUserMessage(file: string): Promise<string | undefined> {
	let fh: fs.promises.FileHandle | undefined;
	try {
		fh = await fs.promises.open(file, "r");
		const size = (await fh.stat()).size;
		const buf = Buffer.alloc(256 * 1024);
		const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
		const lines = buf.subarray(0, bytesRead).toString("utf8").split("\n");
		if (size > bytesRead) lines.pop(); // the last line is cut off mid-way: never parse a partial line
		for (const line of lines.slice(1)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			let event: unknown;
			try {
				event = JSON.parse(trimmed);
			} catch {
				continue;
			}
			if (!event || typeof event !== "object") continue;
			const rec = event as { type?: unknown; message?: { role?: unknown; content?: unknown } };
			if (rec.type !== "message" || rec.message?.role !== "user") continue;
			const text = textParts(rec.message.content).trim();
			if (!text || text.startsWith("<xiegent-")) continue;
			const flat = redactText(text).replace(/\s+/g, " ").trim();
			return [...flat].slice(0, 200).join("");
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		await fh?.close().catch(() => {});
	}
}

/** Date + empty query: one line per session in range, oldest first, with its first user message. */
async function listSessionsByDate(opts: SearchOptions, range: DateRange): Promise<string> {
	const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT), MAX_LIMIT);
	const scope: SessionScope = opts.scope === "all" ? "all" : "project";
	const wantCwd = normPath(opts.cwd ?? "");
	const exclude = opts.excludeFile ? normPath(opts.excludeFile) : undefined;
	const files = listSessionFiles(opts.root);
	if (files.length === 0) return "no sessions";
	const recent = files.filter((f) => inDateRange(f, range)).slice(0, MAX_FILES);
	let skipped = files.length - recent.length;
	let badLines = 0;
	let scanned = 0;
	const entries: { started: Date; file: string; first: string | undefined }[] = [];
	for (const file of recent) {
		if (exclude && normPath(file) === exclude) continue;
		try {
			if ((await fs.promises.stat(file)).size > MAX_FILE_BYTES) {
				skipped += 1;
				continue;
			}
		} catch {
			skipped += 1;
			continue;
		}
		const header = await readHeader(file);
		if (header.bad) {
			badLines += 1;
			if (scope === "project") continue;
		} else if (scope === "project" && normPath(header.cwd ?? "") !== wantCwd) continue;
		scanned += 1;
		const started = fileStartedAt(file);
		if (started) entries.push({ started, file, first: await firstUserMessage(file) });
	}
	entries.sort((a, b) => a.started.getTime() - b.started.getTime());
	const lines = [`scanned ${scanned} of ${files.length} sessions (skipped ${skipped} files, ${badLines} bad lines)`];
	if (entries.length === 0) {
		lines.push("no sessions in range");
		return lines.join("\n");
	}
	for (const e of entries.slice(0, limit)) lines.push(`- ${localDateTimeStr(e.started)} · ${path.basename(e.file)} · ${e.first ?? "(not found)"}`);
	return lines.join("\n");
}

/** Date part of an "<ISO date>_<uuid>.jsonl" file name, else "unknown". */
function fileDate(file: string): string {
	const m = /^(\d{4}-\d{2}-\d{2})/.exec(path.basename(file));
	return m ? m[1] : "unknown";
}

/**
 * Search past sessions and return the tool result text: a coverage line, then one
 * hit per line group with date, file name, role and a masked snippet.
 */
export async function searchSessions(opts: SearchOptions): Promise<string> {
	let range: DateRange | undefined;
	if (opts.date !== undefined && opts.date.trim() !== "") {
		const parsed = parseDateRange(opts.date);
		if (typeof parsed === "string") return parsed;
		range = parsed;
	}
	const query = opts.query.trim();
	if (!query) return range ? listSessionsByDate(opts, range) : "session_search: query is empty";
	const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT), MAX_LIMIT);
	const scope: SessionScope = opts.scope === "all" ? "all" : "project";
	const wantCwd = normPath(opts.cwd ?? "");
	const exclude = opts.excludeFile ? normPath(opts.excludeFile) : undefined;

	const files = listSessionFiles(opts.root);
	if (files.length === 0) return "no sessions";

	// Date filtering comes before the MAX_FILES cut, so an old in-range session is not crowded out by newer files.
	const recent = (range ? files.filter((f) => inDateRange(f, range)) : files).slice(0, MAX_FILES);
	let skipped = files.length - recent.length;
	let badLines = 0;
	let truncatedSessions = 0;
	let scanned = 0;
	let budget = MAX_TOTAL_CHARS;
	const docs: Doc[] = [];

	for (const file of recent) {
		if (exclude && normPath(file) === exclude) continue;
		let size = 0;
		try {
			size = (await fs.promises.stat(file)).size;
		} catch {
			skipped += 1;
			continue;
		}
		if (size > MAX_FILE_BYTES) {
			skipped += 1;
			continue;
		}
		const header = await readHeader(file);
		if (header.bad) {
			badLines += 1;
			if (scope === "project") continue; // cwd unknown: cannot prove it belongs here
		} else if (scope === "project" && normPath(header.cwd ?? "") !== wantCwd) continue;
		scanned += 1;
		const allowance = Math.min(MAX_SESSION_CHARS, budget);
		if (allowance <= 0) {
			truncatedSessions += 1;
			continue;
		}
		const scan = await scanFile(file, allowance);
		badLines += scan.badLines;
		budget -= scan.used;
		if (scan.truncated) truncatedSessions += 1;
		scan.chunks.forEach((chunk, i) => {
			docs.push({ id: `${file}\u0000${chunk.role}\u0000${i}`, text: chunk.text, file, role: chunk.role, msg: chunk.msg });
		});
	}

	const truncated = truncatedSessions > 0 ? `, truncated ${truncatedSessions} sessions` : "";
	const lines = [`scanned ${scanned} of ${files.length} sessions (skipped ${skipped} files, ${badLines} bad lines${truncated})`];
	const byId = new Map(docs.map((d) => [d.id, d]));
	// Overlapping windows repeat text, so rank more than `limit` and keep one hit per
	// session+role+message: the best scoring window of that message.
	const hits: typeof docs = [];
	const seen = new Set<string>();
	for (const hit of rank(docs, query, docs.length)) {
		const doc = byId.get(hit.id);
		if (!doc) continue;
		const key = `${doc.file}\u0000${doc.role}\u0000${doc.msg}`;
		if (seen.has(key)) continue;
		seen.add(key);
		hits.push(doc);
		if (hits.length >= limit) break;
	}
	if (hits.length === 0) {
		lines.push(scanned === 0 ? "no sessions in scope" : "no matches");
		return lines.join("\n");
	}
	for (const doc of hits) {
		lines.push(`- ${fileDate(doc.file)} · ${path.basename(doc.file)} · ${doc.role}`);
		lines.push(`  ${snippetFor(doc.text, query)}`);
	}
	return lines.join("\n");
}

export const DEFAULT_SEMANTIC_TIMEOUT_MS = 8_000;
export const DEFAULT_SESSION_INDEX_TIMEOUT_MS = 180_000;
export const MAX_CSEARCH_STDOUT_BYTES = 1_048_576;
export const DEFAULT_CSEARCH_SCRIPT = SHARED_DEFAULT_CSEARCH_SCRIPT;
const MAX_CSEARCH_STDERR_BYTES = 4096;

export type FallbackReason = "timeout" | "no-index" | "cli-error" | "bad-json" | "disabled";

export interface CsearchRunRequest {
	command: string;
	args: string[];
	stdin: string;
	timeoutMs: number;
	maxStdoutBytes: number;
	shell: false;
	signal?: AbortSignal;
}

export interface CsearchRunResult {
	exitCode: number | null;
	stdout: string;
	stderr?: string;
	timedOut?: boolean;
	stdoutOverflow?: boolean;
	spawnError?: string;
}

export type CsearchRunner = (req: CsearchRunRequest) => Promise<CsearchRunResult>;

export interface HybridSearchOptions extends SearchOptions {
	semanticTimeoutMs?: number;
	csearchScript?: string;
	csearchHome?: string;
	env?: Record<string, string | undefined>;
	uvBin?: string;
	csearchRunner?: CsearchRunner;
	semanticEnabled?: boolean;
}

export interface SessionIndexOptions {
	root: string;
	csearchScript?: string;
	csearchHome?: string;
	env?: Record<string, string | undefined>;
	uvBin?: string;
	timeoutMs?: number;
	csearchRunner?: CsearchRunner;
	signal?: AbortSignal;
}

/** Remove NUL and ASCII control chars except tab and newline. */
export function stripControlChars(text: string): string {
	return text.replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
}

/** Shared resolution (design R7): arg -> `CSEARCH_SCRIPT` -> `install.json` -> default. */
export function resolveCsearchScript(
	explicit?: string,
	opts: { csearchHome?: string; env?: Record<string, string | undefined> } = {},
): string {
	return resolveCsearchScriptPath({ csearchScript: explicit, csearchHome: opts.csearchHome, env: opts.env });
}

function killChild(child: ChildProcess): void {
	try {
		child.kill("SIGTERM");
	} catch {
		/* already exited */
	}
	const hard = setTimeout(() => {
		try {
			child.kill("SIGKILL");
		} catch {
			/* already exited */
		}
	}, 250);
	hard.unref?.();
}

/** Runs a csearch CLI command with shell:false, stdin delivery, timeout kill, and 1MB stdout cap. */
export function runCsearchProcess(req: CsearchRunRequest): Promise<CsearchRunResult> {
	if (req.signal?.aborted) {
		return Promise.resolve({ exitCode: null, stdout: "", timedOut: true });
	}
	return new Promise<CsearchRunResult>((resolve) => {
		let settled = false;
		let timedOut = false;
		let stdoutOverflow = false;
		const stdoutChunks: Buffer[] = [];
		let stdoutBytes = 0;
		const stderrChunks: Buffer[] = [];
		let stderrBytes = 0;

		let child: ChildProcess;
		let timer: ReturnType<typeof setTimeout> | undefined;

		const finish = (res: CsearchRunResult): void => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			req.signal?.removeEventListener("abort", onAbort);
			resolve(res);
		};

		const onAbort = (): void => {
			timedOut = true;
			if (child) killChild(child);
			finish({
				exitCode: null,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				timedOut: true,
			});
		};

		try {
			child = spawn(req.command, req.args, {
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (err) {
			finish({
				exitCode: null,
				stdout: "",
				spawnError: err instanceof Error ? err.message : String(err),
			});
			return;
		}

		req.signal?.addEventListener("abort", onAbort, { once: true });

		timer = setTimeout(() => {
			timedOut = true;
			killChild(child);
			finish({
				exitCode: null,
				stdout: Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				timedOut: true,
			});
		}, req.timeoutMs);
		timer.unref?.();

		child.stdout?.on("data", (chunk: Buffer) => {
			if (settled) return;
			stdoutBytes += chunk.length;
			if (stdoutBytes > req.maxStdoutBytes) {
				stdoutOverflow = true;
				killChild(child);
				finish({
					exitCode: null,
					stdout: "",
					stderr: Buffer.concat(stderrChunks).toString("utf8"),
					stdoutOverflow: true,
				});
				return;
			}
			stdoutChunks.push(chunk);
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			if (settled || stderrBytes >= MAX_CSEARCH_STDERR_BYTES) return;
			const take = chunk.subarray(0, MAX_CSEARCH_STDERR_BYTES - stderrBytes);
			stderrChunks.push(take);
			stderrBytes += take.length;
		});

		child.on("error", (err) => {
			finish({
				exitCode: null,
				stdout: "",
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				spawnError: err.message,
			});
		});

		child.on("close", (code) => {
			finish({
				exitCode: code,
				stdout: stdoutOverflow ? "" : Buffer.concat(stdoutChunks).toString("utf8"),
				stderr: Buffer.concat(stderrChunks).toString("utf8"),
				timedOut,
				stdoutOverflow,
			});
		});

		if (child.stdin) {
			child.stdin.on("error", () => {
				/* ignore EPIPE when the child exits before reading stdin */
			});
			child.stdin.end(req.stdin, "utf8");
		}
	});
}

async function runWithTimeout(runner: CsearchRunner, req: CsearchRunRequest): Promise<CsearchRunResult> {
	const ac = new AbortController();
	const onExternalAbort = () => ac.abort();
	if (req.signal) {
		if (req.signal.aborted) return { exitCode: null, stdout: "", timedOut: true };
		req.signal.addEventListener("abort", onExternalAbort, { once: true });
	}
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			runner({ ...req, signal: ac.signal }),
			new Promise<CsearchRunResult>((resolve) => {
				timer = setTimeout(() => {
					ac.abort();
					resolve({ exitCode: null, stdout: "", timedOut: true });
				}, req.timeoutMs);
				timer.unref?.();
			}),
		]);
	} finally {
		if (timer) clearTimeout(timer);
		req.signal?.removeEventListener("abort", onExternalAbort);
	}
}

/** Runs `csearch.py session-index --sessions-root <dir> --json` in the background. */
export async function runCsearchSessionIndex(opts: SessionIndexOptions): Promise<CsearchRunResult> {
	const scriptPath = resolveCsearchScript(opts.csearchScript, { csearchHome: opts.csearchHome, env: opts.env });
	if (!opts.csearchRunner && !fs.existsSync(scriptPath)) {
		return { exitCode: null, stdout: "", spawnError: "csearch script not found" };
	}
	const timeoutMs =
		typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
			? opts.timeoutMs
			: DEFAULT_SESSION_INDEX_TIMEOUT_MS;
	const runner = opts.csearchRunner ?? runCsearchProcess;
	return runWithTimeout(runner, {
		command: opts.uvBin || "uv",
		args: ["run", "--script", scriptPath, "session-index", "--sessions-root", opts.root, "--json"],
		stdin: "",
		timeoutMs,
		maxStdoutBytes: MAX_CSEARCH_STDOUT_BYTES,
		shell: false,
		signal: opts.signal,
	});
}

function appendFallbackReason(bm25Text: string, reason: FallbackReason): string {
	const nl = bm25Text.indexOf("\n");
	if (nl < 0) return `${bm25Text} · mode: bm25 (${reason})`;
	return `${bm25Text.slice(0, nl)} · mode: bm25 (${reason})${bm25Text.slice(nl)}`;
}

/**
 * Tries csearch semantic session search first (query over stdin, shell:false, default
 * 8,000ms timeout) and falls back to local BM25 `searchSessions` on any failure.
 */
export async function searchSessionsHybrid(opts: HybridSearchOptions): Promise<string> {
	const cleanedQuery = stripControlChars(opts.query ?? "");
	// A date always takes the local path (before the empty-query check): the semantic CLI has no date filter.
	if (opts.date !== undefined && opts.date.trim() !== "") return searchSessions({ ...opts, query: cleanedQuery });
	if (!cleanedQuery.trim()) return "session_search: query is empty";

	const fallback = async (reason: FallbackReason): Promise<string> => {
		const bm25 = await searchSessions({ ...opts, query: cleanedQuery });
		return appendFallbackReason(bm25, reason);
	};

	if (opts.semanticEnabled === false) return fallback("disabled");

	const limit = Math.min(Math.max(1, Math.trunc(opts.limit ?? DEFAULT_LIMIT) || DEFAULT_LIMIT), MAX_LIMIT);
	const scope: SessionScope = opts.scope === "all" ? "all" : "project";
	const scriptPath = resolveCsearchScript(opts.csearchScript, { csearchHome: opts.csearchHome, env: opts.env });
	if (!opts.csearchRunner && !fs.existsSync(scriptPath)) {
		return fallback("cli-error");
	}

	const timeoutMs =
		typeof opts.semanticTimeoutMs === "number" && Number.isFinite(opts.semanticTimeoutMs) && opts.semanticTimeoutMs > 0
			? opts.semanticTimeoutMs
			: DEFAULT_SEMANTIC_TIMEOUT_MS;

	const args = [
		"run",
		"--script",
		scriptPath,
		"session-search",
		"--sessions-root",
		opts.root,
		"--scope",
		scope,
		"--limit",
		String(limit),
		"--query-stdin",
		"--json",
	];
	if (opts.cwd) args.push("--cwd", opts.cwd);
	if (opts.excludeFile) args.push("--exclude-file", opts.excludeFile);

	const runner = opts.csearchRunner ?? runCsearchProcess;
	let runRes: CsearchRunResult;
	try {
		runRes = await runWithTimeout(runner, {
			command: opts.uvBin || "uv",
			args,
			stdin: cleanedQuery,
			timeoutMs,
			maxStdoutBytes: MAX_CSEARCH_STDOUT_BYTES,
			shell: false,
		});
	} catch {
		return fallback("cli-error");
	}

	if (runRes.timedOut) return fallback("timeout");
	if (runRes.spawnError) return fallback("cli-error");
	if (runRes.stdoutOverflow || Buffer.byteLength(runRes.stdout, "utf8") > MAX_CSEARCH_STDOUT_BYTES) {
		return fallback("cli-error");
	}
	if (runRes.exitCode !== 0) return fallback("cli-error");

	let parsed: unknown;
	try {
		parsed = JSON.parse(runRes.stdout);
	} catch {
		return fallback("bad-json");
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return fallback("bad-json");
	}

	const rec = parsed as Record<string, unknown>;
	if (rec.ok !== true) return fallback("cli-error");
	if (rec.index_missing === true) return fallback("no-index");
	if (!Array.isArray(rec.hits)) return fallback("bad-json");

	const mode = rec.mode === "local_index" ? "local_index" : "semantic";
	const indexedSessions =
		typeof rec.indexed_sessions === "number" && Number.isFinite(rec.indexed_sessions)
			? Math.max(0, Math.trunc(rec.indexed_sessions))
			: 0;
	const rawHits = rec.hits
		.filter((h): h is Record<string, unknown> => Boolean(h) && typeof h === "object" && !Array.isArray(h))
		.slice(0, limit);

	const lines = [`mode: ${mode} · ${rawHits.length} hits (${indexedSessions} sessions indexed)`];
	if (rawHits.length === 0) {
		lines.push("no matches");
		return lines.join("\n");
	}

	for (const hit of rawHits) {
		const rawFileName =
			typeof hit.file_name === "string" && hit.file_name.trim()
				? hit.file_name
				: typeof hit.file_path === "string"
					? hit.file_path
					: "";
		const fileName = rawFileName ? path.basename(stripControlChars(rawFileName).trim()) : "unknown";
		const date =
			typeof hit.date === "string" && hit.date.trim()
				? stripControlChars(hit.date).trim()
				: fileDate(fileName);
		const role = typeof hit.role === "string" && hit.role.trim() ? stripControlChars(hit.role).trim() : "assistant";
		const rawSnippet = typeof hit.snippet === "string" ? hit.snippet : "";
		const snippet = redactText(stripControlChars(rawSnippet)).replace(/\s+/g, " ").trim();
		lines.push(`- ${date} · ${fileName} · ${role}`);
		lines.push(`  ${snippet}`);
	}
	return lines.join("\n");
}
