/**
 * bg_run and powershell as the guards see them. bg_run runs its command with `bash -c -- <command>` in its cwd
 * (xiegent-ux/bg/process.ts), so every guard that judges bash commands must judge a bg_run call
 * the same way. Design: docs/specs/2026-11-08-bg-run-guard-parity-design.md.
 * pi's optional `powershell` tool runs a script, which bash would start as `pwsh -Command '<script>'`.
 */
import * as path from "node:path";

export const BG_RUN_TOOL = "bg_run";
export const POWERSHELL_TOOL = "powershell";

export interface ShellCall {
	command: string;
	cwd: string;
}

/** The command and directory bg_run runs with. bg_run's execute and every guard use this one conversion. */
export function bgRunShellCall(input: unknown, ctxCwd: string | undefined): ShellCall {
	const p = input != null && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : {};
	return {
		command: String(p.command ?? ""),
		// A relative cwd is relative to the session folder, not to wherever the pi process was started (#117).
		cwd: path.resolve(ctxCwd || process.cwd(), String(p.cwd ?? "")),
	};
}

/**
 * Whether bash and PowerShell read the text as the same words: plain words, `&&` and simple quoted text. Elsewhere they part: a lone CR
 * ends a PowerShell statement, `\\` does not escape there, and the backtick, `$`, `;`, `#` and `--%` mean something else or something more.
 */
export function readsSameInPowerShell(text: string): boolean {
	// A quoted word where a command starts is a text for PowerShell, not a program: `'./check.sh' && git push` runs no check.
	if (/(?:^|&)\s*["']/.test(text)) return false;
	// `iex "..."` runs its text there and is an unknown program in bash.
	if (/\b(?:iex|invoke-expression)\b/i.test(text)) return false;
	// A quote is the end of its word: `'a''b'` is `a'b` there and `ab` in bash, and `'a'b` is two words there.
	return /^(?:[\w ./:=+&~-]|(?:'[^'\r\n\u2018-\u201b]+'|"[^"\\`$\r\n\u201c-\u201e]+")(?=[ &]|$))*$/.test(text);
}

/**
 * The script of `pwsh -NoProfile -Command '<script>'`, which is what asShellToolCall makes of a powershell call too, when both shells read it
 * alike. A `;` and a pipe into grep, a program, mean the same in both: `gh pr checks 5 ... | grep -qx true && gh pr merge 5 --squash`.
 */
export function plainPowerShell(command: string): string | undefined {
	const start = /^(?:pwsh|powershell)(?:\.exe)?(?: -(?:nologo|noprofile|nop|noninteractive|(?:executionpolicy|ep) \w+))* -(?:command|c) (["'])(?=[^])/i.exec(command);
	if (start === null || !command.endsWith(start[1])) return undefined;
	const text = command.slice(start[0].length, -1);
	const parts = start[1] === "'" ? text.split("'\\''") : [text];
	const script = parts.join("'");
	if (parts.some((p) => p.includes(start[1])) || (start[1] === '"' && /[$`\\]/.test(text))) return undefined;
	return readsSameInPowerShell(script.replace(/ \| (?=grep )|; /g, " && ")) ? script : undefined;
}

/** A guard's view of a tool call: bg_run and powershell become the bash call they amount to (bg_run's in its own cwd); any other tool is returned unchanged. */
export function asShellToolCall(
	toolName: string,
	input: unknown,
	ctxCwd: string | undefined,
): { toolName: string; input: unknown; cwd: string | undefined } {
	if (toolName === POWERSHELL_TOOL) {
		const script = String((input as { command?: unknown } | null | undefined)?.command ?? "");
		return { toolName: "bash", input: { command: `pwsh -NoProfile -Command '${script.replaceAll("'", "'\\''")}'` }, cwd: ctxCwd };
	}
	if (toolName !== BG_RUN_TOOL) return { toolName, input, cwd: ctxCwd };
	const sc = bgRunShellCall(input, ctxCwd);
	return { toolName: "bash", input: { command: sc.command }, cwd: sc.cwd };
}
