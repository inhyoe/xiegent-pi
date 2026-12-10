import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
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

export interface ModelChildOpts {
	model: string;
	thinking?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	cwd?: string;
}

const DEFAULT_TIMEOUT_MS = 180000;

/**
 * Runs one tool-less pi child and resolves with its final assistant text.
 * Rejects with the provider errorMessage when stopReason is error or the
 * exit code is non-zero, with "timed out" after timeoutMs, and with
 * "aborted" as soon as signal aborts. `label` only appears in error text.
 */
export function runModelChild(label: string, prompt: string, opts: ModelChildOpts): Promise<string> {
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
			reject(new Error(`${label} child aborted`));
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
			finish(() => reject(new Error(`${label} child timed out after ${timeoutMs} ms`)));
		}, timeoutMs);
		timer.unref();
		const onAbort = () => {
			kill();
			finish(() => reject(new Error(`${label} child aborted`)));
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
					reject(new Error(errorMessage || stderr.trim() || `${label} child failed with exit code ${code ?? 1}`));
					return;
				}
				if ((code ?? 1) !== 0) {
					reject(new Error(errorMessage || stderr.trim() || `${label} child failed with exit code ${code ?? 1}`));
					return;
				}
				if (!finalText) {
					reject(new Error(`${label} child produced no text answer`));
					return;
				}
				resolve(finalText);
			});
		});
	});
}
