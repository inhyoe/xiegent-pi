/**
 * QA evidence check for xiegent-task (see ./index.ts).
 *
 * The qa agent has twice reported checks as PASS that it never ran, so every PASS
 * claim in a qa report must carry raw command output as evidence. This module scans
 * a finished qa child's report: for each checklist line that says PASS it checks
 * whether evidence follows in that item (a fenced code block, an inline command in
 * backticks plus output, an existing screenshot/log file, or a quoted output line).
 * PASS items without evidence are listed in a warning that the caller prepends to
 * the lead-facing text.
 *
 * Display-only: the child's text is never changed beyond the prepended warning, the
 * check never blocks, and every entry point fails open (any error returns the text
 * unchanged). XIEGENT_QA_EVIDENCE=off turns it off. Non-qa roles are untouched.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "../shared/flags.ts";

export const QA_EVIDENCE_FLAG = "XIEGENT_QA_EVIDENCE";
/** Lines scanned past one PASS line while looking for its evidence. */
const MAX_ITEM_LINES = 25;
/** Bare items named in the warning before it switches to "+N more". */
const MAX_ITEMS_LISTED = 10;
const LABEL_CHARS = 60;

export interface QaEvidenceFinding {
	/** Short labels of the PASS items that carry no evidence. */
	bare: string[];
	/** Cited evidence files that do not exist on disk. */
	missingFiles: string[];
}

const PASS_RE = /\bPASS\b/;
const IGNORE_RE = /\bFAIL(ED)?\b|\bBLOCKED\b/;
/** The report's overall verdict line ("QA: PASS") is a summary, not a checklist claim. */
const VERDICT_RE = /^\s*QA\s*:/;
/** Starts a new item, so the previous PASS item's evidence scan stops here. */
const ITEM_START_RE = /^\s*(?:[-*]|\d+[.)]|\|)/;
const HEADING_RE = /^\s*#{1,6}\s/;
const QUOTE_RE = /^\s*>/;
const INDENTED_RE = /^(?:\s{2,}|\t)\S/;
const PROMPT_RE = /^\s*\$/;
const BACKTICK_RE = /`[^`\n]+`/;
/** Backticked text that reads like a command (not a single quoted word): has a space, slash or $. */
const BACKTICK_CMD_RE = /`[^`\n]*[\s/$][^`\n]*`/;
/** `` `cmd` → output `` / `` `cmd`: output `` on one line. */
const BACKTICK_OUTPUT_RE = /`[^`\n]+`\s*(?:→|=>|:)\s*\S/;
const EVIDENCE_EXT = "png|jpe?g|gif|webp|bmp|log|txt|md|mp4|mov|json";
const FILE_TOKEN_RE = new RegExp(`\\S+\\.(?:${EVIDENCE_EXT})\\b`, "gi");
const PLACEHOLDER_RE = /^(?:-+|n\/a|na|none|tbd|todo|\?)?$/i;

export function isQaTarget(target: string | undefined): boolean {
	return target === "agent:qa";
}

/** A path segment that is only an evidence extension (".md"), not a file name. */
const EXT_ONLY_SEGMENT_RE = new RegExp(`^\\.(?:${EVIDENCE_EXT})$`, "i");
/** Characters that cannot make up a file name: dots, slashes and glob syntax. */
const NON_NAME_CHARS = "./*?[]{}";

/**
 * True when the token names a file: the last segment has a real name before its extension
 * (not "*.md") and no segment is only an extension (".md/.txt", "(.log/.json)", "`.md/.txt`").
 */
function namesAFile(tok: string): boolean {
	const segs = tok.split("/").filter((s) => s !== "");
	if (segs.length === 0) return false;
	if (segs.some((s) => EXT_ONLY_SEGMENT_RE.test(s))) return false;
	const base = segs[segs.length - 1]!;
	const name = base.slice(0, base.lastIndexOf("."));
	return [...name].some((c) => !NON_NAME_CHARS.includes(c));
}

/** Path-ish tokens with an evidence extension: absolute, ~/, ./ or containing a slash. Bare names are prose, not citations. */
function citedFiles(text: string): string[] {
	const out: string[] = [];
	for (const m of text.match(FILE_TOKEN_RE) ?? []) {
		let tok = m.replace(/^[("'`[]+/, "").replace(/[,;:!?'`")\].]+$/, "");
		if (!tok) continue;
		if (!/^(~\/|\/|\.\.?\/)/.test(tok) && !tok.includes("/")) continue;
		if (!namesAFile(tok)) continue;
		try {
			if (tok.startsWith("~/")) tok = path.join(os.homedir(), tok.slice(2));
		} catch {
			/* without a home dir the raw token is checked as-is */
		}
		if (!out.includes(tok)) out.push(tok);
	}
	return out;
}

function shortLabel(s: string, fallback: string): string {
	const t = s.replace(/\s+/g, " ").trim();
	const cut = t.length > LABEL_CHARS ? `${t.slice(0, LABEL_CHARS)}…` : t;
	return cut || fallback;
}

/** Human label for a bare checklist line: strip the marker, emoji and the PASS word itself. */
function checklistLabel(line: string, index: number): string {
	const s = line
		.replace(/^\s*(?:[-*]\s*(?:\[[ xX]\]\s*)?|\d+[.)]\s*)/, "")
		.replace(/[✅❌⚠✔✗]|\uFE0F/g, "")
		.replace(/\bPASS\b/, "")
		.replace(/^[\s:|>–—-]+|[\s:|>–—-]+$/g, "");
	return shortLabel(s, `line ${index + 1}`);
}

export function scanQaEvidence(report: string, opts?: { exists?: (p: string) => boolean }): QaEvidenceFinding {
	const rawExists = opts?.exists ?? ((p: string) => fs.existsSync(p));
	const exists = (p: string): boolean => {
		try {
			return rawExists(p);
		} catch {
			return true; // fail-open: an uncheckable path is not reported missing
		}
	};
	const bare: string[] = [];
	const missingFiles: string[] = [];
	const noteMissing = (text: string): void => {
		for (const f of citedFiles(text)) {
			if (!exists(f) && !missingFiles.includes(f)) missingFiles.push(f);
		}
	};

	const lines = String(report ?? "").split("\n");
	// Fence map: PASS words inside a pasted block are quoted output, not claims.
	const fenceMark = new Array<boolean>(lines.length).fill(false);
	const inside = new Array<boolean>(lines.length).fill(false);
	let open = false;
	lines.forEach((line, i) => {
		const count = (line.match(/```/g) ?? []).length;
		inside[i] = open;
		if (count > 0) fenceMark[i] = true;
		if (count % 2 === 1) open = !open;
	});

	const isPassLine = (i: number): boolean => {
		if (inside[i]) return false;
		const line = lines[i];
		if (VERDICT_RE.test(line)) return false;
		if (IGNORE_RE.test(line)) return false;
		return PASS_RE.test(line);
	};

	for (let i = 0; i < lines.length; i++) {
		if (!isPassLine(i)) continue;
		const line = lines[i];
		if (fenceMark[i]) continue; // the PASS sits on a fence line: the block itself is the evidence
		if (/^\s*\|/.test(line)) {
			// Table row: the evidence lives in the cell(s) after the PASS cell.
			const parts = line.trim().split("|");
			if (parts.length > 0 && parts[0].trim() === "") parts.shift();
			if (parts.length > 0 && parts[parts.length - 1].trim() === "") parts.pop();
			const cells = parts.map((c) => c.trim());
			const passIdx = cells.findIndex((c) => PASS_RE.test(c) && !IGNORE_RE.test(c));
			if (passIdx < 0) continue;
			const ev = cells.slice(passIdx + 1).join(" | ").trim();
			noteMissing(ev);
			const files = citedFiles(ev);
			const rest = ev
				.replace(FILE_TOKEN_RE, "")
				.replace(/[|;:,()[\]"'`\-–—]+/g, " ")
				.trim();
			const evidenced = files.some((f) => exists(f)) || (rest !== "" && !PLACEHOLDER_RE.test(rest));
			if (!evidenced) bare.push(shortLabel(cells.find((c) => c !== "") ?? "", `row ${i + 1}`));
			continue;
		}
		// Checklist/prose line: collect the item (the line plus its evidence lines).
		const item: number[] = [i];
		let j = i + 1;
		while (item.length < MAX_ITEM_LINES && j < lines.length) {
			if (isPassLine(j)) break; // the next claim starts its own item
			if (HEADING_RE.test(lines[j])) break;
			if (inside[j] || fenceMark[j]) {
				item.push(j);
				j++;
				continue; // fenced evidence belongs to the item
			}
			if (lines[j].trim() === "") {
				// Past blank lines only a fence, quote or indented continuation still belongs here.
				let k = j;
				while (k < lines.length && lines[k].trim() === "" && !fenceMark[k]) k++;
				if (k < lines.length && (fenceMark[k] || QUOTE_RE.test(lines[k]) || INDENTED_RE.test(lines[k])) && !isPassLine(k)) {
					j = k;
					continue;
				}
				break;
			}
			if (ITEM_START_RE.test(lines[j])) break;
			item.push(j);
			j++;
		}
		const text = item.map((n) => lines[n]).join("\n");
		noteMissing(text);
		const plain = item.filter((n) => !inside[n] && !fenceMark[n]);
		const hasFence = item.some((n) => fenceMark[n]);
		const hasQuote = plain.some((n) => QUOTE_RE.test(lines[n]));
		const sameLine = plain.some((n) => BACKTICK_RE.test(lines[n]) && BACKTICK_OUTPUT_RE.test(lines[n]));
		const cmdLines = plain.filter((n) => BACKTICK_CMD_RE.test(lines[n]));
		const outLines = item.filter((n) => !fenceMark[n] && (INDENTED_RE.test(lines[n]) || PROMPT_RE.test(lines[n])));
		const multiLine = cmdLines.some((b) => outLines.some((o) => o !== b));
		const hasFile = citedFiles(text).some((f) => exists(f));
		if (!hasFence && !hasQuote && !sameLine && !multiLine && !hasFile) bare.push(checklistLabel(line, i));
	}
	return { bare, missingFiles };
}

export function qaEvidenceWarningText(f: QaEvidenceFinding): string | undefined {
	if (f.bare.length === 0 && f.missingFiles.length === 0) return undefined;
	const parts: string[] = [];
	if (f.bare.length > 0) {
		const items = f.bare.length > MAX_ITEMS_LISTED ? [...f.bare.slice(0, MAX_ITEMS_LISTED), `+${f.bare.length - MAX_ITEMS_LISTED} more`] : f.bare;
		parts.push(
			f.bare.length === 1
				? `1 PASS claim has no evidence (item: ${items[0]})`
				: `${f.bare.length} PASS claims have no evidence (items: ${items.join("; ")})`,
		);
	}
	if (f.missingFiles.length > 0) parts.push(`cited file missing: ${f.missingFiles.join(", ")}`);
	return `[qa-evidence] ${parts.join(". ")}. Verify them yourself before trusting.`;
}

/**
 * Prepend the evidence warning to lead-facing qa output. Returns the text
 * unchanged for other roles, when the flag is off, or on any error.
 */
export function annotateQaOutput(target: string | undefined, output: string): string {
	try {
		if (!isQaTarget(target)) return output;
		if (isOff(QA_EVIDENCE_FLAG)) return output;
		if (!output || !PASS_RE.test(output)) return output;
		const w = qaEvidenceWarningText(scanQaEvidence(output));
		return w ? `${w}\n\n${output}` : output;
	} catch {
		return output;
	}
}
