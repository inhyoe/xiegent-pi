import * as path from "node:path";
import { globToRegExp } from "./glob.ts";

function splitTopLevel(s: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < s.length; i++) {
		if (s[i] === "{") depth++;
		else if (s[i] === "}") depth = Math.max(0, depth - 1);
		else if (s[i] === "," && depth === 0) {
			parts.push(s.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(s.slice(start));
	return parts;
}

export function expandBraces(s: string): string[] {
	const open = s.indexOf("{");
	if (open === -1) return [s];
	let depth = 0;
	let close = -1;
	for (let i = open; i < s.length; i++) {
		if (s[i] === "{") depth++;
		else if (s[i] === "}") {
			depth--;
			if (depth === 0) {
				close = i;
				break;
			}
		}
	}
	if (close === -1) return [s];
	const head = s.slice(0, open);
	const tail = s.slice(close + 1);
	const out: string[] = [];
	for (const part of splitTopLevel(s.slice(open + 1, close))) {
		for (const rest of expandBraces(head + part + tail)) out.push(rest);
	}
	return out;
}

// `:` and `\` are token chars so a Windows path (C:\a\SKILL.md or C:/a/SKILL.md) stays one
// token; without them only the last segment matched and resolved against the cwd.
const TOKEN_RE = /[A-Za-z0-9_.\\/~{},@+:-]+/g;
const READ_LINE_RE = /\bread\b|읽/i;

function stripToken(raw: string): string {
	let s = raw;
	while (s.length > 0 && (s[0] === "`" || s[0] === '"' || s[0] === "'")) s = s.slice(1);
	while (s.length > 0) {
		const last = s[s.length - 1];
		if (last === "`" || last === '"' || last === "'") s = s.slice(0, -1);
		else if (last === ")" || last === "," || last === "." || last === ":" || last === ";") s = s.slice(0, -1);
		else break;
	}
	return s;
}

function resolvePromptPath(p: string, cwd: string, home: string): string {
	if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(home, p.slice(2));
	return path.resolve(cwd, p);
}

export function extractMustReads(
	prompt: string,
	opts: { cwd: string; home: string; exists: (abs: string) => boolean; max?: number },
): string[] {
	const max = opts.max ?? 30;
	const out: string[] = [];
	const seen = new Set<string>();
	for (const line of prompt.split("\n")) {
		if (out.length >= max) break;
		const onReadLine = READ_LINE_RE.test(line);
		TOKEN_RE.lastIndex = 0;
		let m: RegExpExecArray | null;
		while ((m = TOKEN_RE.exec(line)) !== null) {
			const rawToken = stripToken(m[0]);
			// URLs are not local files. A trailing :line(:col) after .md is a location inside
			// the file, not part of its path; the suffix anchor leaves a drive colon (C:\) alone.
			if (rawToken.includes("://")) continue;
			const token = rawToken.replace(/\.md:\d+(?::\d+)?$/, ".md");
			if (!token.endsWith(".md")) continue;
			const expanded = expandBraces(token);
			if (!expanded.some((e) => path.basename(e) === "SKILL.md") && !onReadLine) continue;
			for (const e of expanded) {
				if (out.length >= max) break;
				const abs = resolvePromptPath(e, opts.cwd, opts.home);
				if (seen.has(abs)) continue;
				seen.add(abs);
				if (opts.exists(abs)) out.push(abs);
			}
		}
	}
	return out;
}

export function skillNames(paths: string[]): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const p of paths) {
		if (path.basename(p) !== "SKILL.md") continue;
		const dir = path.dirname(p);
		if (seen.has(dir)) continue;
		seen.add(dir);
		out.push(dir);
	}
	return out;
}

export interface ReadsConfig {
	rules: { paths: string[]; read: string[]; report?: string[] }[];
}

export function requiredByConfig(
	config: unknown,
	relPath: string,
	opts: { cwd: string; home: string },
): { read: string[]; report: string[] } {
	const rules: unknown = (config as ReadsConfig | null | undefined)?.rules;
	if (!Array.isArray(rules)) return { read: [], report: [] };
	const read: string[] = [];
	const report: string[] = [];
	const seenRead = new Set<string>();
	const seenReport = new Set<string>();
	for (const rule of rules) {
		if (typeof rule !== "object" || rule === null) continue;
		const paths: unknown = (rule as { paths?: unknown }).paths;
		if (!Array.isArray(paths)) continue;
		let hit = false;
		for (const g of paths) {
			if (typeof g !== "string") continue;
			try {
				if (globToRegExp(g).test(relPath)) {
					hit = true;
					break;
				}
			} catch {
				continue;
			}
		}
		if (!hit) continue;
		const reads: unknown = (rule as { read?: unknown }).read;
		if (Array.isArray(reads)) {
			for (const item of reads) {
				if (typeof item !== "string") continue;
				for (const e of expandBraces(item)) {
					const abs = resolvePromptPath(e, opts.cwd, opts.home);
					if (seenRead.has(abs)) continue;
					seenRead.add(abs);
					read.push(abs);
				}
			}
		}
		const reps: unknown = (rule as { report?: unknown }).report;
		if (Array.isArray(reps)) {
			for (const name of reps) {
				if (typeof name !== "string") continue;
				if (seenReport.has(name)) continue;
				seenReport.add(name);
				report.push(name);
			}
		}
	}
	return { read, report };
}

export class ReadCoverage {
	private ranges = new Map<string, Array<[number, number]>>();

	mark(abs: string, from: number, to: number): void {
		let list = this.ranges.get(abs);
		if (!list) {
			list = [];
			this.ranges.set(abs, list);
		}
		const lo = Math.max(1, Math.floor(from));
		const hi = Math.floor(to);
		if (lo > hi) return;
		list.push([lo, hi]);
		list.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
		const merged: Array<[number, number]> = [];
		for (const r of list) {
			const last = merged[merged.length - 1];
			if (last && r[0] <= last[1] + 1) last[1] = Math.max(last[1], r[1]);
			else merged.push([r[0], r[1]]);
		}
		this.ranges.set(abs, merged);
	}

	covered(abs: string): number {
		const list = this.ranges.get(abs);
		if (!list) return 0;
		return list.reduce((n, [a, b]) => n + (b - a + 1), 0);
	}

	isFull(abs: string, totalLines: number): boolean {
		if (!this.ranges.has(abs)) return false;
		if (totalLines <= 0) return true;
		return this.covered(abs) >= totalLines;
	}
}

export function readRange(
	input: { offset?: number | null; limit?: number | null },
	totalLines: number,
	maxLines = 2000,
): [number, number] {
	if (totalLines === 0) return [1, 0];
	const from = Math.max(1, input.offset ?? 1);
	const to = Math.min(totalLines, from + (input.limit ?? maxLines) - 1, from + maxLines - 1);
	return [from, to];
}

export function missingReads(
	required: string[],
	coverage: ReadCoverage,
	lineCount: (abs: string) => number,
): { path: string; covered: number; total: number }[] {
	const out: { path: string; covered: number; total: number }[] = [];
	for (const p of required) {
		const total = lineCount(p);
		if (coverage.isFull(p, total)) continue;
		out.push({ path: p, covered: coverage.covered(p), total });
	}
	return out;
}

export function formatBlockReason(
	missing: { path: string; covered: number; total: number }[],
	display: (abs: string) => string,
): string {
	const lines = [
		"Read these files in full with the read tool before editing (your instructions or the project rules require it):",
	];
	for (const m of missing) {
		if (m.covered === 0) lines.push(`- ${display(m.path)} (not read)`);
		else lines.push(`- ${display(m.path)} (lines read: ${m.covered} of ${m.total}; read the rest with offset)`);
	}
	lines.push("Then retry the edit.");
	return lines.join("\n");
}

export function missingReports(finalText: string, names: string[]): string[] {
	const hay = finalText.toLowerCase();
	return names.filter((n) => !hay.includes(n.toLowerCase()));
}
