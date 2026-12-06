/**
 * Shared `csearch.py` path resolution (design R7/K4): argument -> `CSEARCH_SCRIPT` ->
 * `$CSEARCH_HOME/install.json`'s `script` -> the default path. The install.json value is only
 * trusted when it is a string, an absolute path, named `csearch.py` (case-insensitive) and an
 * actual regular file; anything else (missing file, broken JSON, other value) silently falls
 * through to the default. Test seams are arguments (`csearchHome`, `env`), never env mutation.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolveCsearchHome } from "./colab-client.ts";

export const DEFAULT_CSEARCH_SCRIPT = path.join(os.homedir(), ".csearch", "csearch.py");
export const CSEARCH_INSTALL_FILE = "install.json";

export interface ResolveCsearchScriptOptions {
	csearchScript?: string;
	csearchHome?: string;
	env?: Record<string, string | undefined>;
	/** Alias for `env` (csearch-mcp's existing seam name). */
	baseEnv?: Record<string, string | undefined>;
}

function isAbsoluteScriptPath(value: string): boolean {
	return path.isAbsolute(value) || path.win32.isAbsolute(value);
}

function installJsonScript(csearchHome: string | undefined, env: Record<string, string | undefined>): string | undefined {
	const home = resolveCsearchHome(csearchHome ?? env.CSEARCH_HOME);
	let raw: unknown;
	try {
		raw = JSON.parse(fs.readFileSync(path.join(home, CSEARCH_INSTALL_FILE), "utf8"));
	} catch {
		return undefined;
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const script = (raw as Record<string, unknown>).script;
	if (typeof script !== "string" || script.trim() === "") return undefined;
	if (!isAbsoluteScriptPath(script)) return undefined;
	if (script.split(/[\\/]/).pop()?.toLowerCase() !== "csearch.py") return undefined;
	try {
		return fs.statSync(script, { throwIfNoEntry: false })?.isFile() === true ? script : undefined;
	} catch {
		return undefined;
	}
}

export function resolveCsearchScriptPath(opts: ResolveCsearchScriptOptions = {}): string {
	if (typeof opts.csearchScript === "string" && opts.csearchScript.trim() !== "") return opts.csearchScript.trim();
	const env = opts.env ?? opts.baseEnv ?? process.env;
	const fromEnv = env.CSEARCH_SCRIPT;
	if (typeof fromEnv === "string" && fromEnv.trim() !== "") return fromEnv.trim();
	return installJsonScript(opts.csearchHome, env) ?? DEFAULT_CSEARCH_SCRIPT;
}
