/**
 * Xiegent warden: the Jev classifier judges every successful write/edit against the
 * project's pi-warden.md (each `#` heading is one rule; a `paths:` line scopes it to
 * matching files). One bool question per applicable rule asks whether the change violates
 * it, and the verdict is appended to the tool result so the writer sees it and fixes
 * violations. Advisory, fail-open: never blocks, never throws, and adds nothing when
 * the judge fails.
 * `XIEGENT_WARDEN=off` disables it.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { classifyJev } from "../../shared/jev-fallback.ts";
import { isOff } from "../../shared/flags.ts";
import { piToolTarget } from "../../shared/pi-path.ts";
import { redactText } from "../../shared/redact.ts";
import { buildJudgeInput, findWardenFile, formatVerdict, parseWardenRules, rulesForFile, selectRules } from "./rules.ts";
import type { WardenRule } from "./rules.ts";

/** Total wait for the whole provider chain, not per provider: the tool result waits on it. */
const JUDGE_TIMEOUT_MS = 10_000;
const JUDGE_INPUT_CHARS = 6000;
const VERDICT_THRESHOLD = 0.7;
const LOG_PATH = path.join(os.homedir(), ".xiegent", "warden-log.jsonl");

/** Parsed rules by warden file, re-read only when the file's mtime changes. */
const ruleCache = new Map<string, { mtimeMs: number; rules: WardenRule[] }>();

function loadRules(wardenFile: string): WardenRule[] | undefined {
	let mtimeMs: number;
	try {
		mtimeMs = fs.statSync(wardenFile).mtimeMs;
	} catch {
		ruleCache.delete(wardenFile);
		return undefined;
	}
	const hit = ruleCache.get(wardenFile);
	if (hit && hit.mtimeMs === mtimeMs) return hit.rules;
	let rules: WardenRule[];
	try {
		rules = parseWardenRules(fs.readFileSync(wardenFile, "utf8"));
	} catch {
		return undefined;
	}
	ruleCache.set(wardenFile, { mtimeMs, rules });
	return rules;
}

/**
 * Appends a note to the tool result. structuredContent passes through untouched:
 * replacing only content would drop it for programmatic callers (docs/extensions.md).
 */
function withNote(event: any, text: string): any {
	const out: any = { content: [...(event.content ?? []), { type: "text", text }] };
	if (event.structuredContent !== undefined) out.structuredContent = event.structuredContent;
	return out;
}

/** One JSON line per judgement (never file content); write errors are ignored. */
function appendLog(entry: Record<string, unknown>): void {
	try {
		fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
		fs.appendFileSync(LOG_PATH, `${JSON.stringify(entry)}\n`);
	} catch {
		/* ignore write errors */
	}
}

export default function xiegentWarden(pi: ExtensionAPI): void {
	pi.on("tool_result", async (event: any, ctx: any) => {
		if (isOff("XIEGENT_WARDEN")) return undefined;
		try {
			if (event.toolName !== "write" && event.toolName !== "edit") return undefined;
			if (event.isError) return undefined;
			const inputPath = event.input?.path;
			if (typeof inputPath !== "string" || inputPath === "") return undefined;
			const cwd = ctx?.cwd ?? process.cwd();
			const file = piToolTarget(event.toolName, inputPath, cwd);
			const wardenFile = findWardenFile(file, cwd, fs.existsSync);
			if (!wardenFile) return undefined;
			const rules = loadRules(wardenFile);
			if (!rules) return undefined;
			const rel = path.relative(path.dirname(wardenFile), file).split(path.sep).join("/");
			const selected = selectRules(rulesForFile(rules, rel));
			const judged = buildJudgeInput(event.toolName, event.input ?? {}, Infinity);
			if (selected.length === 0 || !judged) return undefined;
			const masked = redactText(judged);
			// Keep the truncation marker even if masking shrinks an over-cap raw change.
			const change = judged.length > JUDGE_INPUT_CHARS || masked.length > JUDGE_INPUT_CHARS
				? masked.slice(0, JUDGE_INPUT_CHARS) + "\n[truncated]"
				: masked;
			const registry = ctx?.modelRegistry;
			const started = Date.now();
			if (!registry) return undefined;
			// One call answers all questions (docs/codemode.md#classify); one bool question per rule.
			const questions: Record<string, unknown> = {};
			selected.forEach((rule, i) => {
				questions[`rule${i}`] = {
					type: "bool",
					instructions: `Does this change to ${rel} violate the rule "${rule.title}"?\nRule: ${rule.body}`,
					criteria: { true: "The change violates the rule.", false: "The change does not violate the rule." },
				};
			});
			// One signal for the chain: a provider that ignores it still loses the race at the deadline.
			const deadline = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
			const res: any = await Promise.race([
				classifyJev(registry, { state: { file: rel, change }, questions }, { timeoutMs: JUDGE_TIMEOUT_MS, maxRetries: 0, signal: deadline }),
				new Promise((resolve) => deadline.addEventListener("abort", () => resolve(undefined), { once: true })),
			]);
			if (!res || res.stopReason !== "stop") return undefined;
			const results = selected.flatMap((rule, i) => {
			const p = res.answers?.[`rule${i}`]?.probability;
			return typeof p === "number" && Number.isFinite(p) && p >= 0 && p <= 1
				? [{ title: rule.title, probability: p }]
				: [];
		});
		const unchecked = selected.length - results.length;
			const violations = results.filter((r) => r.probability >= VERDICT_THRESHOLD).map((r) => ({ title: r.title, p: r.probability }));
			appendLog({
				ts: new Date().toISOString(),
				project: cwd,
				file: path.relative(cwd, file).split(path.sep).join("/"),
				tool: event.toolName,
				rules: selected.map((r) => r.title),
				checked: results.length,
				violations,
				provider: res.provider ?? "unknown",
				ms: Date.now() - started,
			});
			if (results.length === 0) return undefined;
			const verdict = formatVerdict(results, VERDICT_THRESHOLD);
			return withNote(event, unchecked ? `${verdict}\nJev warden: ${unchecked} rule(s) unchecked (missing or invalid answers).` : verdict);
		} catch {
			return undefined; // advisory, fail-open: never blocks, never throws
		}
	});
}
