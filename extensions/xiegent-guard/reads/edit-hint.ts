/**
 * Edit-failure hint for xiegent-reads.
 *
 * When an `edit` call fails with "Could not find edits[N] ...", the agent
 * usually re-reads the file and retries, costing a full extra turn. This
 * module finds the closest matching region of the current file so the tool
 * result can carry a short hint and the agent can fix oldText immediately.
 *
 * Pure module except for hintForFailedEditFile (stat + read): never throws
 * (fail-open), skips files over MAX_FILE_BYTES, caps output lines.
 */

import * as fs from "node:fs";
import { redactText } from "../../shared/redact.ts";

/** Files larger than this are skipped (no hint). */
export const MAX_FILE_BYTES = 2 * 1024 * 1024;

/** At most this many file lines are shown in a hint. */
export const MAX_HINT_LINES = 15;

/** Minimum window score (matched old lines / non-empty old lines) for a hint. */
export const MIN_SCORE = 0.5;

/** Matches the pi edit tool's oldText error; group 1 is the edit index. */
const EDIT_FAIL_RE = /Could not find edits\[(\d+)\]/;

/** Long lines are cut so one hint stays small. */
const MAX_LINE_CHARS = 300;

/** First line shown in the fallback message is cut to this length. */
const MAX_FALLBACK_LINE_CHARS = 120;

/** Parse the failed edit index out of an edit error message. */
export function parseFailedEditIndex(errorText: string): number | undefined {
	try {
		const m = EDIT_FAIL_RE.exec(errorText);
		if (!m) return undefined;
		const n = Number(m[1]);
		return Number.isSafeInteger(n) && n >= 0 ? n : undefined;
	} catch {
		return undefined;
	}
}

function splitLines(text: string): string[] {
	const parts = text.replace(/\r\n?/g, "\n").split("\n");
	if (parts.length > 0 && parts[parts.length - 1] === "") parts.pop();
	return parts;
}

/** Whitespace-insensitive line form: trim + collapse every whitespace run. */
export function normalizeLine(line: string): string {
	return line.trim().replace(/\s+/g, " ");
}

/** First non-empty (after trim) line of oldText, trimmed. */
export function firstNonEmptyLine(oldText: string): string | undefined {
	try {
		for (const line of splitLines(oldText)) {
			const t = line.trim();
			if (t !== "") return t;
		}
		return undefined;
	} catch {
		return undefined;
	}
}

export interface MatchWindow {
	/** 0-based start line in the file. */
	start: number;
	/** 0-based exclusive end line in the file. */
	end: number;
	score: number;
}

/**
 * Slide a window of oldText's line count over the file lines and score each
 * position by how many non-empty old lines appear in it (whitespace-insensitive).
 * Ties prefer windows containing oldText's first non-empty line, then earliest.
 */
export function findBestWindow(
	fileLines: readonly string[],
	oldLines: readonly string[],
): MatchWindow | undefined {
	try {
		if (fileLines.length === 0 || oldLines.length === 0) return undefined;
		const normFile = fileLines.map(normalizeLine);
		const normOld = oldLines.map(normalizeLine);
		const keys = normOld.filter((l) => l !== "");
		if (keys.length === 0) return undefined;

		const width = Math.max(1, Math.min(oldLines.length, MAX_HINT_LINES, fileLines.length));
		const first = keys[0];
		let best: MatchWindow | undefined;
		let bestHasFirst = false;

		for (let start = 0; start + width <= normFile.length; start++) {
			const window = normFile.slice(start, start + width);
			let matched = 0;
			for (const k of keys) {
				if (window.includes(k)) matched++;
			}
			const score = matched / keys.length;
			if (matched < 1 || score < MIN_SCORE) continue;
			const hasFirst = window.includes(first);
			if (
				best === undefined ||
				score > best.score ||
				(score === best.score && hasFirst && !bestHasFirst)
			) {
				best = { start, end: start + width, score };
				bestHasFirst = hasFirst;
				if (score >= 1 && hasFirst) break;
			}
		}
		return best;
	} catch {
		return undefined;
	}
}

function cut(s: string, max: number): string {
	return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * Build the hint text for a failed edit, or undefined when no hint applies
 * (unparseable error, missing oldText, oversized file). Pure: takes the file
 * text and byte size instead of reading.
 */
export function hintForFailedEdit(
	errorText: string,
	edits: unknown,
	fileText: string | undefined,
	fileBytes: number,
	mask: (text: string) => string = redactText,
): string | undefined {
	try {
		if (typeof errorText !== "string" || errorText === "") return undefined;
		if (typeof fileText !== "string") return undefined;
		if (!Number.isFinite(fileBytes) || fileBytes > MAX_FILE_BYTES) return undefined;
		const index = parseFailedEditIndex(errorText);
		if (index === undefined) return undefined;
		const list = Array.isArray(edits) ? edits : undefined;
		const oldText = list?.[index]?.oldText;
		if (typeof oldText !== "string" || oldText === "") return undefined;

		const first = firstNonEmptyLine(mask(oldText));
		const fallback = first
			? `oldText not found; the file may have changed - read lines around ${cut(first, MAX_FALLBACK_LINE_CHARS)} again`
			: "oldText not found; the file may have changed - read the file again";

		const fileLines = splitLines(fileText);
		const oldLines = splitLines(oldText);
		const best = findBestWindow(fileLines, oldLines);
		if (!best) return fallback;

		// Mask the bounded source before taking a window or cutting a line. Do not invent line
		// numbers when a multiline replacement changes their mapping.
		const safeText = mask(fileText);
		const safeLines = safeText === fileText ? fileLines : splitLines(safeText);
		const range = `lines ${best.start + 1}-${best.end}`;
		if (safeLines.length !== fileLines.length) return `Closest current region (${range}): read those lines again.`;
		const out: string[] = [`Closest current text (${range}):`];
		for (let i = best.start; i < best.end; i++) {
			out.push(`${i + 1}: ${cut(safeLines[i] ?? "", MAX_LINE_CHARS)}`);
		}
		return out.join("\n");
	} catch {
		return undefined;
	}
}

/** Collect model-facing text (plus common error fields) from a tool_result event. */
export function eventText(event: {
	content?: unknown;
	error?: unknown;
	errorMessage?: unknown;
	message?: unknown;
}): string {
	try {
		const parts: string[] = [];
		const content = (event as { content?: unknown })?.content;
		if (Array.isArray(content)) {
			for (const p of content) {
				const t = (p as { text?: unknown })?.text;
				if (typeof t === "string" && t !== "") parts.push(t);
			}
		}
		for (const key of ["error", "errorMessage", "message"] as const) {
			const v = (event as Record<string, unknown>)?.[key];
			if (typeof v === "string" && v !== "") parts.push(v);
			else if (v instanceof Error && v.message !== "") parts.push(v.message);
		}
		return parts.join("\n");
	} catch {
		return "";
	}
}

/**
 * IO wrapper: stat + read the edited file (size-capped), then build the hint.
 * Never throws; returns undefined whenever no hint applies.
 */
export function hintForFailedEditFile(
	event: { content?: unknown; error?: unknown; input?: unknown },
	absPath: string,
): string | undefined {
	try {
		if (typeof absPath !== "string" || absPath === "") return undefined;
		const input = (event as { input?: unknown })?.input as
			| { edits?: unknown }
			| undefined;
		const errorText = eventText(event);
		if (parseFailedEditIndex(errorText) === undefined) return undefined;
		let size: number;
		try {
			const st = fs.statSync(absPath);
			if (!st.isFile()) return undefined;
			size = st.size;
		} catch {
			return undefined;
		}
		if (size > MAX_FILE_BYTES) return undefined;
		let text: string;
		try {
			text = fs.readFileSync(absPath, "utf8");
		} catch {
			return undefined;
		}
		return hintForFailedEdit(errorText, input?.edits, text, size);
	} catch {
		return undefined;
	}
}
