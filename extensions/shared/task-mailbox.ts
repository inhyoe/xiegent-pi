/**
 * 자식-리드 우편함 (task mailbox): the on-disk transport between the lead pi session and a
 * background child task process. One directory per task, shared by parent and child:
 *
 *   <dir>/questions/<id>.json  { id, question, at }
 *   <dir>/answers/<id>.json    { id, answer, at }
 *   <dir>/reports/<seq>.json   { text, at }
 *   <dir>/inbox/<seq>.json     { message, at }  (lead instructions not tied to a question)
 *
 * Consumers track what they already saw with an in-memory cursor (no seen/ dir): the child
 * drains lead instructions with takeInstructions, the parent drains questions/reports with
 * drainNew. Sequence names are a zero-padded counter plus a random suffix, so concurrent
 * writers in different processes never collide and sort order is stable.
 *
 * No pi imports: only node:fs/path/crypto. Readers never throw on a missing or corrupt
 * file: they skip it. All writes are atomic (temp file in the same dir, then rename) so a
 * reader never sees a half-written file.
 */
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

/** One child question waiting for (or holding) a lead answer. */
export interface MailboxQuestion {
	id: string;
	question: string;
	at: number;
}

/** One child progress report. */
export interface MailboxReport {
	text: string;
	at: number;
}

interface MailboxAcknowledgments {
	questions: string[];
	reports: string[];
	/** A file is remembered only after its immutable question id is known to match the filename. */
	questionFiles?: string[];
}

/** What a parent drainNew caller already saw, including cleanup of earlier retry mailboxes. */
export interface MailboxCursor extends MailboxAcknowledgments {
	directory?: string;
	previousAttempts?: [directory: string, acknowledged: MailboxAcknowledgments][];
}

/** drainNew options: omit the cursor (or pass emptyCursor()) for the first call. */
export interface MailboxDrain {
	questions: MailboxQuestion[];
	reports: MailboxReport[];
	cursor: MailboxCursor;
}

export interface WaitForAnswerOptions {
	timeoutMs: number;
	pollMs?: number;
	signal?: AbortSignal;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

const QUESTIONS = "questions";
const ANSWERS = "answers";
const REPORTS = "reports";
const INBOX = "inbox";
const EXPIRED = "expired";

/** A fresh cursor that has seen nothing yet. */
export function emptyCursor(): MailboxCursor {
	return { questions: [], reports: [] };
}

/** Creates the mailbox dir and its questions/answers/reports/inbox/expired subdirs. */
export function createMailbox(dir: string): void {
	fs.mkdirSync(dir, { recursive: true });
	for (const sub of [QUESTIONS, ANSWERS, REPORTS, INBOX, EXPIRED]) {
		fs.mkdirSync(path.join(dir, sub), { recursive: true });
	}
}

/** Writes content to file atomically: temp file (dot-prefixed, non-.json) in the same dir, then rename. */
function writeAtomic(file: string, content: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = path.join(path.dirname(file), `.tmp-${crypto.randomUUID()}.tmp`);
	try {
		fs.writeFileSync(tmp, content);
		fs.renameSync(tmp, file);
	} catch (err) {
		try {
			fs.unlinkSync(tmp);
		} catch {
			/* ignore cleanup failure */
		}
		throw err;
	}
}

/** JSON file names in a subdir, sorted, skipping temp/hidden files. Never throws. */
function listJson(subdir: string): string[] {
	let files: string[];
	try {
		files = fs.readdirSync(subdir);
	} catch {
		return [];
	}
	return files.filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
}

/** Parses a JSON file. Returns undefined on missing/corrupt/partial files instead of throwing. */
function readJsonFile(file: string): unknown {
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch {
		return undefined;
	}
}

/**
 * The one question-id shape, shared with the task registry's render gate (the stricter of the
 * two): safe as a file name and safe verbatim in the harness opening-tag attribute the lead
 * reads. postQuestion ids from randomUUID always match; a hand-written mailbox file whose id
 * does not is malformed and is skipped everywhere (drainNew, pendingQuestions, answers).
 */
const QUESTION_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
function safeId(id: string): boolean {
	return typeof id === "string" && QUESTION_ID_RE.test(id);
}

function asQuestion(v: unknown): MailboxQuestion | undefined {
	if (!v || typeof v !== "object") return undefined;
	const q = v as Record<string, unknown>;
	if (typeof q.id !== "string" || !safeId(q.id) || typeof q.question !== "string" || typeof q.at !== "number") {
		return undefined;
	}
	return { id: q.id, question: q.question, at: q.at };
}

function asReport(v: unknown): MailboxReport | undefined {
	if (!v || typeof v !== "object") return undefined;
	const r = v as Record<string, unknown>;
	if (typeof r.text !== "string" || typeof r.at !== "number") return undefined;
	return { text: r.text, at: r.at };
}

function asAnswer(v: unknown): string | undefined {
	if (!v || typeof v !== "object") return undefined;
	const a = (v as Record<string, unknown>).answer;
	return typeof a === "string" ? a : undefined;
}

function asInstruction(v: unknown): string | undefined {
	if (!v || typeof v !== "object") return undefined;
	const m = (v as Record<string, unknown>).message;
	return typeof m === "string" ? m : undefined;
}

/** Next sequence name for a subdir: zero-padded counter above the existing max, plus a random suffix. */
function nextSeqFile(subdir: string): string {
	let max = 0;
	for (const f of listJson(subdir)) {
		const m = /^(\d+)(?:-|\.)/.exec(f);
		if (m) max = Math.max(max, Number(m[1]));
	}
	return `${String(max + 1).padStart(6, "0")}-${crypto.randomBytes(4).toString("hex")}.json`;
}

function byQuestionOrder(a: MailboxQuestion, b: MailboxQuestion): number {
	return a.at - b.at || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** Child side: posts a question for the lead. Returns the question id. */
export function postQuestion(dir: string, question: string): string {
	const id = crypto.randomUUID();
	writeAtomic(
		path.join(dir, QUESTIONS, `${id}.json`),
		JSON.stringify({ id, question, at: Date.now() }),
	);
	return id;
}

function readAnswer(dir: string, id: string): string | undefined {
	if (!safeId(id)) return undefined;
	return asAnswer(readJsonFile(path.join(dir, ANSWERS, `${id}.json`)));
}

/** True when the question was closed via expireQuestion. Tolerates a missing expired/ dir. */
function isExpired(dir: string, id: string): boolean {
	if (!safeId(id)) return false;
	const v = readJsonFile(path.join(dir, EXPIRED, `${id}.json`));
	if (!v || typeof v !== "object") return false;
	const e = v as Record<string, unknown>;
	return typeof e.id === "string" && typeof e.reason === "string" && typeof e.at === "number";
}

/**
 * Parent/child side: atomically marks a question closed so a late lead answer can never
 * land on it (`expired/<id>.json` { id, reason, at }). Returns true when this call
 * expired the question, false when there was nothing to expire (unknown id, already
 * expired) or when an answer already exists (the answer is kept, nothing is written).
 * Tolerates mailboxes created before the expired/ dir existed (the write creates it).
 */
export function expireQuestion(dir: string, id: string, reason: "timeout" | "aborted"): boolean {
	if (!safeId(id)) return false;
	if (!asQuestion(readJsonFile(path.join(dir, QUESTIONS, `${id}.json`)))) return false;
	if (isExpired(dir, id)) return false;
	if (readAnswer(dir, id) !== undefined) return false;
	writeAtomic(
		path.join(dir, EXPIRED, `${id}.json`),
		JSON.stringify({ id, reason, at: Date.now() }),
	);
	return true;
}

/**
 * Child side: polls answers/<id>.json until the lead answers, the timeout passes, or the
 * signal aborts. Resolves to the answer, or undefined on timeout/abort. A corrupt answer
 * file is ignored (keeps polling). now/sleep are injectable for tests.
 */
export async function waitForAnswer(
	dir: string,
	id: string,
	opts: WaitForAnswerOptions,
): Promise<string | undefined> {
	const pollMs = opts.pollMs ?? 1000;
	const now = opts.now ?? Date.now;
	const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
	const deadline = now() + opts.timeoutMs;
	for (;;) {
		if (opts.signal?.aborted) return undefined;
		const answer = readAnswer(dir, id);
		if (answer !== undefined) return answer;
		if (now() >= deadline) return undefined;
		await sleep(Math.min(pollMs, Math.max(0, deadline - now())));
	}
}

/** Child side: posts a progress report. Returns the report file name. */
export function postReport(dir: string, text: string): string {
	const name = nextSeqFile(path.join(dir, REPORTS));
	writeAtomic(path.join(dir, REPORTS, name), JSON.stringify({ text, at: Date.now() }));
	return name;
}

/** Child side: returns pending lead instructions in order and consumes them (deletes their files). */
export function takeInstructions(dir: string): string[] {
	const out: string[] = [];
	for (const name of listJson(path.join(dir, INBOX))) {
		const file = path.join(dir, INBOX, name);
		const message = asInstruction(readJsonFile(file));
		if (message === undefined) continue;
		out.push(message);
		try {
			fs.unlinkSync(file);
		} catch {
			/* already consumed elsewhere */
		}
	}
	return out;
}

/**
 * Parent side: returns the questions and reports that appeared since cursor (ordered:
 * questions by time, reports by sequence), plus the updated cursor. Corrupt files are skipped.
 */
export function drainNew(dir: string, cursor?: MailboxCursor): MailboxDrain {
	const directory = path.resolve(dir);
	const previous = new Map(cursor?.previousAttempts);
	const acknowledged = cursor?.directory === undefined || cursor.directory === directory ? cursor : previous.get(directory);
	if (cursor?.directory !== undefined && cursor.directory !== directory) {
		const { questions, reports, questionFiles } = cursor;
		previous.set(cursor.directory, { questions, reports, questionFiles });
	}
	previous.delete(directory);
	const seenQ = new Set(acknowledged?.questions);
	const seenR = new Set(acknowledged?.reports);
	const seenQuestionFiles = new Set(acknowledged?.questionFiles);
	const questions: MailboxQuestion[] = [];
	for (const name of listJson(path.join(dir, QUESTIONS))) {
		if (seenQuestionFiles.has(name)) continue;
		const q = asQuestion(readJsonFile(path.join(dir, QUESTIONS, name)));
		if (!q) continue; // incomplete/corrupt content may be repaired later
		const seen = seenQ.has(q.id);
		seenQ.add(q.id);
		if (name === `${q.id}.json`) seenQuestionFiles.add(name);
		if (!seen && !isExpired(dir, q.id)) questions.push(q);
	}
	const reports: MailboxReport[] = [];
	for (const name of listJson(path.join(dir, REPORTS))) {
		if (seenR.has(name)) continue;
		const r = asReport(readJsonFile(path.join(dir, REPORTS, name)));
		if (!r) continue;
		reports.push(r);
		seenR.add(name);
	}
	questions.sort(byQuestionOrder);
	return {
		questions,
		reports,
		cursor: {
			directory,
			questions: [...seenQ].sort(),
			reports: [...seenR].sort(),
			questionFiles: [...seenQuestionFiles],
			...(previous.size > 0 ? { previousAttempts: [...previous] } : {}),
		},
	};
}

/** Parent side: questions with no (valid) answer yet, oldest first. Expired and corrupt files are skipped. */
export function pendingQuestions(dir: string): MailboxQuestion[] {
	const out: MailboxQuestion[] = [];
	for (const name of listJson(path.join(dir, QUESTIONS))) {
		const q = asQuestion(readJsonFile(path.join(dir, QUESTIONS, name)));
		if (!q) continue;
		if (isExpired(dir, q.id)) continue;
		if (readAnswer(dir, q.id) !== undefined) continue;
		out.push(q);
	}
	out.sort(byQuestionOrder);
	return out;
}

/**
 * Parent side: answers a child question. Returns false (writing nothing) for an unknown id,
 * an already-answered id, or an expired id, true on success.
 */
export function answerQuestion(dir: string, id: string, answer: string): boolean {
	if (!safeId(id)) return false;
	if (!asQuestion(readJsonFile(path.join(dir, QUESTIONS, `${id}.json`)))) return false;
	if (isExpired(dir, id)) return false;
	if (readAnswer(dir, id) !== undefined) return false;
	writeAtomic(
		path.join(dir, ANSWERS, `${id}.json`),
		JSON.stringify({ id, answer, at: Date.now() }),
	);
	return true;
}

/** Parent side: sends a lead instruction not tied to a question. Returns the inbox file name. */
export function sendInstruction(dir: string, message: string): string {
	const name = nextSeqFile(path.join(dir, INBOX));
	writeAtomic(path.join(dir, INBOX, name), JSON.stringify({ message, at: Date.now() }));
	return name;
}
