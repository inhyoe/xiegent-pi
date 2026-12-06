/**
 * Xiegent noninteractive: fills the git environment variables that keep a tool call
 * from waiting on a person (an editor for `git commit` without `-m`, the todo list
 * of `git rebase -i`, a pager, a terminal credential prompt). Runs once when the
 * factory is called; registers no handlers and changes no command string. Not a
 * safety boundary: a command may still set its own variables. A name that already
 * has a value (including the empty string) is left alone, so the user's shell
 * wins. `XIEGENT_NONINTERACTIVE=off` disables it.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";

export const NONINTERACTIVE_ENV: ReadonlyArray<readonly [string, string]> = [
	["GIT_EDITOR", ":"],
	["GIT_SEQUENCE_EDITOR", "false"],
	["GIT_PAGER", "cat"],
	["GIT_TERMINAL_PROMPT", "0"],
];

/** Fills each name that has no value yet. Returns the filled names, in table order. */
export function applyNonInteractiveEnv(env: NodeJS.ProcessEnv): string[] {
	const filled: string[] = [];
	for (const [name, value] of NONINTERACTIVE_ENV) {
		if (env[name] === undefined) {
			env[name] = value;
			filled.push(name);
		}
	}
	return filled;
}

export default function xiegentNoninteractive(pi: ExtensionAPI, opts?: { env?: NodeJS.ProcessEnv }): void {
	void pi;
	const env = opts?.env ?? process.env;
	if (isOff("XIEGENT_NONINTERACTIVE", env)) return;
	applyNonInteractiveEnv(env);
}
