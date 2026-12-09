import { posix, win32 } from "node:path";

export interface WardenRule {
	title: string;
	paths: string[];
	source?: string;
	body: string;
}

function isFence(line: string): boolean {
	return line.trimStart().startsWith("```");
}

function isHeading(line: string): boolean {
	return line.startsWith("# ");
}

function splitMeta(line: string): { key: string; value: string } | undefined {
	const t = line.trimStart();
	if (t.startsWith("paths:")) return { key: "paths", value: t.slice("paths:".length) };
	if (t.startsWith("source:")) return { key: "source", value: t.slice("source:".length) };
	return undefined;
}

export function parseWardenRules(markdown: string): WardenRule[] {
	const rules: WardenRule[] = [];
	let cur: { title: string; paths: string[]; source?: string; body: string[] } | undefined;
	let inFence = false;
	let metaOpen = false;
	const push = () => {
		if (cur) rules.push({ title: cur.title, paths: cur.paths, source: cur.source, body: cur.body.join("\n").trim() });
		cur = undefined;
	};
	for (const line of markdown.split(/\r?\n/)) {
		if (isFence(line)) {
			inFence = !inFence;
			if (cur) {
				cur.body.push(line);
				metaOpen = false;
			}
			continue;
		}
		if (!inFence && isHeading(line)) {
			push();
			cur = { title: line.slice(2).trim(), paths: [], source: undefined, body: [] };
			metaOpen = true;
			continue;
		}
		if (!cur) continue;
		if (metaOpen && line.trim() === "") continue;
		if (metaOpen) {
			const m = splitMeta(line);
			if (m) {
				if (m.key === "paths") cur.paths = m.value.split(",").map((s) => s.trim()).filter((s) => s !== "");
				else cur.source = m.value.trim();
				continue;
			}
			metaOpen = false;
		}
		cur.body.push(line);
	}
	push();
	return rules;
}

import { globToRegExp } from "../../shared/glob.ts";

export function rulesForFile(rules: WardenRule[], relPath: string): WardenRule[] {
	if (relPath.startsWith("../") || relPath.startsWith("/")) return [];
	return rules.filter((r) => r.paths.length === 0 || r.paths.some((g) => globToRegExp(g).test(relPath)));
}

/** A Windows absolute path: a drive letter (C:\ or C:/) or a UNC prefix (\\server\share). */
const WINDOWS_ABSOLUTE = /^(?:[A-Za-z]:[\\/]|\\\\)/;

/**
 * The nearest pi-warden.md from the file's directory up to `stopDirAbs` (inclusive), or undefined. The path flavor
 * follows the file: a Windows path needs the win32 module, because posix dirname() cannot split a backslash and every
 * file under a Windows cwd was "outside" the stop dir (the warden never ran on Windows). The result keeps that flavor.
 */
export function findWardenFile(fileAbs: string, stopDirAbs: string, exists: (p: string) => boolean): string | undefined {
	const p = WINDOWS_ABSOLUTE.test(fileAbs) ? win32 : posix;
	const stop = p.normalize(stopDirAbs);
	const underStop = (dir: string): boolean => {
		const rel = p.relative(stop, dir); // "" at the stop dir; "..", "../x" or an absolute path (other drive) when outside
		return rel !== ".." && !rel.startsWith(".." + p.sep) && !p.isAbsolute(rel);
	};
	let dir = p.dirname(p.normalize(fileAbs));
	for (;;) {
		if (!underStop(dir)) return undefined;
		const cand = p.join(dir, "pi-warden.md");
		if (exists(cand)) return cand;
		if (p.relative(stop, dir) === "") return undefined;
		const parent = p.dirname(dir);
		if (parent === dir) return undefined;
		dir = parent;
	}
}

export function buildJudgeInput(toolName: string, input: any, maxChars: number = 6000): string | undefined {
	let text: string;
	if (toolName === "write") {
		text = String(input?.content ?? "");
	} else if (toolName === "edit") {
		const edits = Array.isArray(input?.edits) ? input.edits : [input];
		text = edits
			.map((e: any) => "--- before\n" + String(e?.oldText ?? "") + "\n+++ after\n" + String(e?.newText ?? ""))
			.join("\n\n");
	} else {
		return undefined;
	}
	if (text.trim() === "") return undefined;
	if (text.length > maxChars) return text.slice(0, maxChars) + "\n[truncated]";
	return text;
}

export function selectRules(rules: WardenRule[], max: number = 12): WardenRule[] {
	return [...rules.filter((r) => r.paths.length > 0), ...rules.filter((r) => r.paths.length === 0)].slice(0, max);
}

export function formatVerdict(results: { title: string; probability: number }[], threshold: number = 0.7): string {
	const hits = results
		.filter((r) => r.probability >= threshold)
		.slice()
		.sort((a, b) => b.probability - a.probability);
	if (hits.length === 0) return `Jev warden: ${results.length} rule(s) checked, no likely violation.`;
	return [
		`Jev warden: ${hits.length} likely violation(s) of ${results.length} rule(s) checked:`,
		...hits.map((h) => `- ${h.title} (p=${h.probability.toFixed(2)})`),
		"Fix these before continuing, or state why the rule does not apply.",
	].join("\n");
}
