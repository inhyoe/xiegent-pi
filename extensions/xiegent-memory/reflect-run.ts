import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Proposal } from "./store.ts";
import { REFLECT_MARKER_LINE } from "./consent.ts";
import type { ReflectionInput } from "./reflect.ts";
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
 * Full instructions for the tool-less Reflection child. The child sees the
 * masked conversation, both rules files, and the notes list, and answers with
 * ONLY a JSON array of Proposal objects ([] when nothing is worth saving).
 */
export function buildReflectionPrompt(input: ReflectionInput): string {
	const notes = input.notes.length > 0 ? input.notes.join("\n") : "(no notes)";
	const nearCap = input.nearCap.length > 0
		? input.nearCap
				.map(
					(scope) =>
						`Near-cap cleanup for ${scope}: the ${scope} rules are over 80% of the 16,000-byte cap, so also merge duplicates and remove stale lines there with replace/remove.`,
				)
				.join("\n")
		: "";
	return [
		"You are the Reflection step for long-term memory. Read the conversation and propose durable memories.",
		"",
		"Answer with ONLY a JSON array of Proposal objects (no prose, no fences outside the array is fine but bare JSON is preferred).",
		'Each Proposal is {scope: "global"|"project", target: "rules:all"|"rules:coding"|"rules:review"|"notes/<name>.md", action: "add"|"replace"|"remove", text?, old?, reason?}.',
		'Answer [] when nothing is worth saving.',
		"",
		"Worth saving:",
		"- preferences the user stated or repeated",
		"- settled decisions",
		"- a failure and how it was solved (save as a note)",
		"- an approach the user praised or approved, with what made it work (save as a note so it can be repeated)",
		"",
		"Not worth saving:",
		"- one-off task details",
		"- guesses",
		"- anything already in the rules",
		"- secrets or credentials (never save passwords, tokens, keys, or anything secret-shaped)",
		"",
		"Existing rules lines:",
		"- do not add a rules line for a mistake an existing rules line already covers: if that line's wording did not cover this case, widen it with replace; otherwise propose a note naming the file that should change and the check it is missing",
		"- when a line of the same kind of mistake exists, prefer replace over add",
		"- never replace or remove a rules line that contains 사용자 지시 or 사용자 결정: a batch with such a proposal is rejected whole",
		REFLECT_MARKER_LINE,
		"",
		"Where to save:",
		'- scope "global" for preferences that apply everywhere, scope "project" for this repository',
		'- target "rules:coding" only for a rule an implementation child must follow while it writes code, "rules:review" only for a rule a reviewer child must follow, and "rules:all" for everything else (it reaches the lead session only)',
		'- target "notes/<name>.md" for experience notes such as a failure and how it was solved',
		"- one short imperative line per rules item",
		'- replace/remove need "old" copied exactly from the current file',
		...(nearCap ? ["", nearCap] : []),
		"",
		"<conversation>",
		input.conversation,
		"</conversation>",
		"",
		"<global-rules>",
		input.rules.global,
		"</global-rules>",
		"",
		"<project-rules>",
		input.rules.project,
		"</project-rules>",
		"",
		"<notes>",
		notes,
		"</notes>",
	].join("\n");
}

/**
 * Collapses repeated leading `notes/` prefixes (`notes/notes/x.md`,
 * `notes/notes/notes/x.md`) to a single `notes/` prefix, leaving
 * `notes/notes.md` and non-notes targets untouched.
 */
export function normalizeProposalTarget(target: string): string {
	return target.replace(/^(?:notes\/){2,}/, "notes/");
}

export function isValidTarget(target: unknown): target is string {
	if (typeof target !== "string") return false;
	if (/^rules:(all|coding|review)$/.test(target)) return true;
	const m = target.match(/^notes\/(.+)$/);
	if (!m) return false;
	const name = m[1];
	if (!name.endsWith(".md") || name === ".md" || name.startsWith(".") || name.includes("/") || name.includes("\\")) return false;
	return true;
}

/**
 * Parses the child's answer: a bare JSON array, or one wrapped in a ```json
 * fence. Throws a clear Error on invalid JSON, a non-array, or any item with
 * a wrong shape.
 */
export function parseProposals(text: string): Proposal[] {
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
	for (const c of candidates) {
		try {
			const v: unknown = JSON.parse(c);
			if (Array.isArray(v)) {
				parsed = v;
				break;
			}
			sawNonArray = true;
		} catch (e) {
			firstError ??= e as Error;
		}
	}
	if (!parsed && !sawNonArray) throw new Error(`reflection: invalid JSON: ${firstError?.message}`);
	if (!Array.isArray(parsed)) throw new Error("reflection: expected a JSON array of proposals");
	return parsed.map((item: unknown, i: number): Proposal => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) {
			throw new Error(`reflection: proposal ${i}: must be an object`);
		}
		const p = item as Record<string, unknown>;
		if (p.scope !== "global" && p.scope !== "project") {
			throw new Error(`reflection: proposal ${i}: unknown scope ${JSON.stringify(p.scope)}`);
		}
		if (p.action !== "add" && p.action !== "replace" && p.action !== "remove") {
			throw new Error(`reflection: proposal ${i}: unknown action ${JSON.stringify(p.action)}`);
		}
		const target = typeof p.target === "string" ? normalizeProposalTarget(p.target) : p.target;
		if (!isValidTarget(target)) {
			throw new Error(`reflection: proposal ${i}: bad target ${JSON.stringify(p.target)}`);
		}
		p.target = target;
		if (p.action === "add" && (typeof p.text !== "string" || !p.text.trim())) {
			throw new Error(`reflection: proposal ${i}: add needs "text"`);
		}
		if (p.action === "replace" && (typeof p.old !== "string" || !p.old || typeof p.text !== "string" || !p.text)) {
			throw new Error(`reflection: proposal ${i}: replace needs "old" and "text"`);
		}
		if (p.action === "remove" && (typeof p.old !== "string" || !p.old)) {
			throw new Error(`reflection: proposal ${i}: remove needs "old"`);
		}
		return item as Proposal;
	});
}

export interface RunReflectionOpts {
	model: string;
	thinking?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	cwd?: string;
}

const DEFAULT_TIMEOUT_MS = 180000;

/**
 * Runs one tool-less Reflection child and resolves with its final assistant
 * text. Rejects with the provider errorMessage when stopReason is error or
 * the exit code is non-zero, with "timed out" after timeoutMs, and with
 * "aborted" as soon as signal aborts.
 */
export function runReflection(prompt: string, opts: RunReflectionOpts): Promise<string> {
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
			reject(new Error("reflection child aborted"));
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
			finish(() => reject(new Error(`reflection child timed out after ${timeoutMs} ms`)));
		}, timeoutMs);
		timer.unref();
		const onAbort = () => {
			kill();
			finish(() => reject(new Error("reflection child aborted")));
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
					reject(new Error(errorMessage || stderr.trim() || `reflection child failed with exit code ${code ?? 1}`));
					return;
				}
				if ((code ?? 1) !== 0) {
					reject(new Error(errorMessage || stderr.trim() || `reflection child failed with exit code ${code ?? 1}`));
					return;
				}
				if (!finalText) {
					reject(new Error("reflection child produced no text answer"));
					return;
				}
				resolve(finalText);
			});
		});
	});
}
