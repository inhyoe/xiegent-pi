/**
 * bg_run as the guards see it. bg_run runs its command with `bash -c -- <command>` in its cwd
 * (xiegent-ux/bg/process.ts), so every guard that judges bash commands must judge a bg_run call
 * the same way. Design: docs/specs/2026-11-08-bg-run-guard-parity-design.md.
 */
import * as path from "node:path";

export const BG_RUN_TOOL = "bg_run";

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

/** A guard's view of a tool call: bg_run becomes the bash call it amounts to (its command, in its cwd); any other tool is returned unchanged. */
export function asShellToolCall(
	toolName: string,
	input: unknown,
	ctxCwd: string | undefined,
): { toolName: string; input: unknown; cwd: string | undefined } {
	if (toolName !== BG_RUN_TOOL) return { toolName, input, cwd: ctxCwd };
	const sc = bgRunShellCall(input, ctxCwd);
	return { toolName: "bash", input: { command: sc.command }, cwd: sc.cwd };
}
