import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Proposal } from "./store.ts";
import type { TidyNoteInput } from "./tidy.ts";
import { sanitizeChildText } from "./child-text.ts";
import { TASK_DEPTH_ENV } from "../shared/task-env.ts";

function piInvocation(args: string[]): { command: string; args: string[] } {
	const script = process.argv[1];
	if (script && !script.startsWith("/$bunfs/") && fs.existsSync(script)) {
		return { command: process.execPath, args: [script, ...args] };
	}
	const exe = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(exe)) return { command: process.execPath, args };
	return { command: "pi", args };
}

/**
 * Full instructions for the tool-less tidy child. The child sees both rules
 * files and the notes list (plus bodies for mechanically chosen candidates)
 * and answers with ONLY a JSON array of Proposal objects ([] when nothing
 * needs tidying).
 */
export function buildTidyPrompt(input: {
	rules: { scope: string; text: string }[];
	notes: TidyNoteInput[];
	maxArchivePerRun?: number;
	maxProposals?: number;
}): string {
	const maxArchivePerRun = input.maxArchivePerRun ?? 3;
	const maxProposals = input.maxProposals ?? 12;
	const rules =
		input.rules.length > 0
			? input.rules.map((r) => `<${r.scope}-rules>\n${r.text}\n</${r.scope}-rules>`).join("\n\n")
			: "(no rules)";
	const notes =
		input.notes.length > 0
			? input.notes
					.map((n) => {
						const recall = `ageDays=${n.ageDays} recallCount=${n.recallCount} daysSinceRecall=${n.daysSinceRecall ?? "never"} retention=${n.retention.toFixed(3)}`;
						const head = `- ${n.scope}/notes/${n.name}: ${n.description} (${n.bytes} bytes, ${recall})`;
						return n.body !== undefined ? `${head}\n<body>\n${n.body}\n</body>` : head;
					})
					.join("\n")
			: "(no notes)";
	return [
		"You are the tidy step for long-term memory. Read the rules and the notes and propose cleanup.",
		"",
		"Answer with ONLY a JSON array of Proposal objects (no prose, no fences outside the array is fine but bare JSON is preferred).",
		'Each Proposal is {scope: "global"|"project", target: "rules:all"|"rules:coding"|"rules:review"|"notes/<name>.md", action: "add"|"replace"|"remove"|"archive", text?, old?, reason}.',
		'"reason" (one line explaining why) is required on every proposal.',
		"Answer [] when nothing needs tidying.",
		"",
		"Judgment rules (Mem0-style ADD/UPDATE/DELETE/NOOP, expressed as Proposal add/replace/remove):",
		"- overlapping rules merge into one line (UPDATE via replace)",
		"- contradictory rules keep the more specific or more recent side and delete the other (DELETE via remove)",
		"- a rule (or part of a rule) whose problem is explicitly recorded as resolved in this input is deleted (DELETE via remove) or cut down to the part still needed (UPDATE via replace). Explicit evidence is only: a resolved marker on the rule line itself ([해결], [해결됨], [resolved]), or a note in <notes> whose description or body says that same problem was fixed or merged (해결됨, 해결, resolved, fixed, merged, PR #n). Name that evidence (the marker or the note path) in reason.",
		"- never delete a rule only because it is old or seems fixed: without such written evidence in this input, keep it. The 사용자 지시/사용자 결정 ban below still wins over resolved evidence.",
		"- a rule with long details moves to a note and the rule line becomes a short pointer (replace the rule, add the note)",
		"- never replace or remove a rules line that contains 사용자 지시 or 사용자 결정: a batch with such a proposal is rejected whole",
		`- at most ${maxProposals} proposals in total per run`,
		"",
		"Notes (you only see bodies for mechanically chosen candidates):",
		"- decide keep (no proposal) / archive / merge (add one merged note, archive the rest)",
		"- notes are NEVER deleted: use action archive with target notes/<name>.md, never remove",
		"- one-off facts past their deadline (a temporary measure until a date, etc.) are archived",
		`- archive at most ${maxArchivePerRun} notes in this run; a batch with more archives is rejected whole. Pick the clearest ${maxArchivePerRun} and leave the rest for a later run.`,
		"",
		rules,
		"",
		"<notes>",
		notes,
		"</notes>",
		"",
		"Now output ONLY the JSON array of proposals. No headings, no prose before or after.",
	].join("\n");
}

function isValidTarget(target: unknown): boolean {
	if (typeof target !== "string") return false;
	if (/^rules:(all|coding|review)$/.test(target)) return true;
	const m = target.match(/^notes\/(.+)$/);
	if (!m) return false;
	const name = m[1];
	if (!name.endsWith(".md") || name === ".md" || name.startsWith(".") || name.includes("/") || name.includes("\\")) return false;
	return true;
}

function isNotesTarget(target: unknown): boolean {
	return typeof target === "string" && target.startsWith("notes/");
}

/**
 * Parses the child's answer: a bare JSON array, or one wrapped in a ```json
 * fence. Throws a clear Error on invalid JSON, a non-array, or any item with
 * a wrong shape. Notes may only be archived, never removed; every proposal
 * needs a one-line reason.
 */
export function parseTidyProposals(text: string): Proposal[] {
	const candidates = [text.trim()];
	const fence = /```(?:json)?\s*([\s\S]*?)\s*```/.exec(text);
	if (fence) candidates.push(fence[1].trim());
	const lines = text.split("\n");
	const open = lines.findIndex((l) => l.trim().startsWith("```"));
	const close = lines.map((l) => l.trim()).lastIndexOf("```");
	if (open >= 0 && close > open) candidates.push(lines.slice(open + 1, close).join("\n").trim());
	let parsed: unknown;
	let firstError: Error | undefined;
	let sawNonArray = false;
	const tryParse = (c: string): boolean => {
		try {
			const v: unknown = JSON.parse(c);
			if (Array.isArray(v)) {
				parsed = v;
				return true;
			}
			sawNonArray = true;
		} catch (e) {
			firstError ??= e as Error;
		}
		return false;
	};
	if (!candidates.some(tryParse)) {
		// legacy target: first fence body, else the whole answer; bracket slice only when its syntax fails
		const raw = (fence ? fence[1] : text).trim();
		let legacySyntaxFailed = false;
		try {
			JSON.parse(raw);
		} catch {
			legacySyntaxFailed = true;
		}
		const start = raw.indexOf("[");
		const end = raw.lastIndexOf("]");
		if (legacySyntaxFailed && start >= 0 && end > start) tryParse(raw.slice(start, end + 1));
	}
	if (!parsed && !sawNonArray) throw new Error(`tidy: invalid JSON: ${firstError?.message}`);
	if (!Array.isArray(parsed)) throw new Error("tidy: expected a JSON array of proposals");
	return parsed.map((item: unknown, i: number): Proposal => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error(`tidy: proposal ${i}: must be an object`);
		}
		const p = item as Record<string, unknown>;
		if (p.scope !== "global" && p.scope !== "project") {
			throw new Error(`tidy: proposal ${i}: unknown scope ${JSON.stringify(p.scope)}`);
		}
		if (p.action !== "add" && p.action !== "replace" && p.action !== "remove" && p.action !== "archive") {
			throw new Error(`tidy: proposal ${i}: unknown action ${JSON.stringify(p.action)}`);
		}
		if (!isValidTarget(p.target)) {
			throw new Error(`tidy: proposal ${i}: bad target ${JSON.stringify(p.target)}`);
		}
		if (typeof p.reason !== "string" || !p.reason.trim()) {
			throw new Error(`tidy: proposal ${i}: "reason" is required`);
		}
		if (p.action === "archive" && !isNotesTarget(p.target)) {
			throw new Error(`tidy: proposal ${i}: archive is only for notes targets`);
		}
		if (p.action === "remove" && isNotesTarget(p.target)) {
			throw new Error(`tidy: proposal ${i}: notes must be archived, not removed`);
		}
		if (p.action === "add" && (typeof p.text !== "string" || !p.text.trim())) {
			throw new Error(`tidy: proposal ${i}: add needs "text"`);
		}
		if (p.action === "replace" && (typeof p.old !== "string" || !p.old || typeof p.text !== "string" || !p.text)) {
			throw new Error(`tidy: proposal ${i}: replace needs "old" and "text"`);
		}
		if (p.action === "remove" && (typeof p.old !== "string" || !p.old)) {
			throw new Error(`tidy: proposal ${i}: remove needs "old"`);
		}
		return item as Proposal;
	});
}

export interface RunTidyOpts {
	model: string;
	thinking?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	cwd?: string;
}

const DEFAULT_TIMEOUT_MS = 180000;

/**
 * Runs one tool-less tidy child and resolves with its final assistant text.
 * Rejects with the provider errorMessage when stopReason is error or the
 * exit code is non-zero, with "timed out" after timeoutMs, and with
 * "aborted" as soon as signal aborts.
 */
export function runTidyModel(prompt: string, opts: RunTidyOpts): Promise<string> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const args = ["--mode", "json", "-p", "--no-session", "--no-tools", "--no-context-files", "--model", opts.model];
	if (opts.thinking) args.push("--thinking", opts.thinking);
	return new Promise<string>((resolve, reject) => {
		let done = false;
		let finalText = "";
		let stopReason: string | undefined;
		let errorMessage: string | undefined;
		let stderr = "";
		const finish = (fn: () => void) => {
			if (done) return;
			done = true;
			if (timer !== undefined) clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			fn();
		};
		if (opts.signal?.aborted) {
			reject(new Error("tidy child aborted"));
			return;
		}
		const inv = piInvocation(args);
		// The prompt goes over stdin, never argv: argv rejects NUL bytes and the
		// Windows command line stops at 32,767 characters.
		let proc: ChildProcess;
		try {
			proc = spawn(inv.command, inv.args, {
				cwd: opts.cwd ?? process.cwd(),
				shell: false,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, [TASK_DEPTH_ENV]: "1" },
			});
		} catch (e) {
			reject(e instanceof Error ? e : new Error(String(e)));
			return;
		}
		// pi reads piped stdin as the prompt and must see EOF, or it hangs
		// (upstream readPipedStdin); a child that exits early EPIPEs the write.
		proc.stdin?.on("error", () => {});
		proc.stdin?.end(sanitizeChildText(prompt), "utf8");
		const kill = () => {
			try {
				proc.kill("SIGTERM");
			} catch {
				/* already gone */
			}
			setTimeout(() => {
				try {
					if (proc.exitCode === null) proc.kill("SIGKILL");
				} catch {
					/* already gone */
				}
			}, 5000).unref();
		};
		const timer = setTimeout(() => {
			kill();
			finish(() => reject(new Error(`tidy child timed out after ${timeoutMs} ms`)));
		}, timeoutMs);
		timer.unref();
		const onAbort = () => {
			kill();
			finish(() => reject(new Error("tidy child aborted")));
		};
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const onLine = (line: string) => {
			if (!line.trim()) return;
			let ev: unknown;
			try {
				ev = JSON.parse(line);
			} catch {
				return;
			}
			const e = ev as { type?: unknown; message?: unknown };
			if (e.type !== "message_end") return;
			const msg = e.message as
				| { role?: unknown; content?: unknown; stopReason?: unknown; errorMessage?: unknown }
				| undefined;
			if (!msg || msg.role !== "assistant") return;
			if (typeof msg.stopReason === "string") stopReason = msg.stopReason;
			if (typeof msg.errorMessage === "string") errorMessage = msg.errorMessage;
			const content = Array.isArray(msg.content) ? msg.content : [];
			const texts = content
				.filter(
					(p: unknown): p is { type: "text"; text: string } =>
						typeof p === "object" && p !== null && (p as { type?: unknown }).type === "text" && typeof (p as { text?: unknown }).text === "string" && (p as { text: string }).text.trim() !== "",
				)
				.map((p) => p.text);
			if (texts.length > 0) finalText = texts.join("\n");
		};
		let buf = "";
		proc.stdout?.on("data", (d) => {
			buf += d.toString();
			const lines = buf.split("\n");
			buf = lines.pop() ?? "";
			for (const l of lines) onLine(l);
		});
		proc.stderr?.on("data", (d) => {
			stderr += d.toString();
		});
		proc.on("error", (e) => {
			kill();
			finish(() => reject(e instanceof Error ? e : new Error(String(e))));
		});
		proc.on("close", (code) => {
			if (buf.trim()) onLine(buf);
			finish(() => {
				if (stopReason === "error") {
					reject(new Error(errorMessage || stderr.trim() || `tidy child failed with exit code ${code ?? 1}`));
					return;
				}
				if ((code ?? 1) !== 0) {
					reject(new Error(errorMessage || stderr.trim() || `tidy child failed with exit code ${code ?? 1}`));
					return;
				}
				if (!finalText) {
					reject(new Error("tidy child produced no text answer"));
					return;
				}
				resolve(finalText);
			});
		});
	});
}
