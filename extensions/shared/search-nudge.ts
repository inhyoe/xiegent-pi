/**
 * Search nudge: when a keyword search (grep/ffgrep) inside the session's cwd finds nothing for the second time inside one
 * request (agent_start..agent_end), one line after that result points at mcp__csearch__semantic_search.
 * csearch indexes only the workspace, so a search elsewhere (`~/.cache`) does not count, and neither does a file-name
 * lookup (find/fffind). Once per request, never after a csearch call, never without the tool, off with XIEGENT_SEARCH_NUDGE=off|0.
 */
import * as os from "node:os";
import * as path from "node:path";
import { isOff } from "./flags.ts";

const CSEARCH = "mcp__csearch__semantic_search";
export const SEARCH_NUDGE =
	"[xiegent-search-nudge] Two keyword searches returned nothing. If you are looking for behavior, flow, or where something is handled, query mcp__csearch__semantic_search once in natural language to narrow down line numbers.";

const EMPTY_PREFIX: Record<string, string> = {
	grep: "No matches found",
	ffgrep: "No matches found",
};

/** True when the search path (default: cwd; `~` is the home folder, as pi's tools read it) lies inside cwd. */
function insideCwd(searchPath: unknown, cwd: string): boolean {
	const p = typeof searchPath === "string" && searchPath !== "" ? searchPath.replace(/^~(?=\/|$)/, os.homedir()) : ".";
	const rel = path.relative(cwd, path.resolve(cwd, p));
	return rel === "" || (!path.isAbsolute(rel) && rel.split(path.sep)[0] !== "..");
}

interface PiLike {
	on(event: string, handler: (event: any, ctx: any) => unknown): unknown;
	getAllTools?(): unknown;
}

function hasCsearch(pi: PiLike): boolean {
	const tools = pi.getAllTools?.();
	return Array.isArray(tools) && tools.some((t: any) => t?.name === CSEARCH);
}

export function registerSearchNudge(pi: PiLike, env: NodeJS.ProcessEnv = process.env): void {
	let misses: number | undefined; // undefined outside a request or after its nudge opportunity
	const stop = (): void => { misses = undefined; };
	const off = (): boolean => isOff("XIEGENT_SEARCH_NUDGE", env) || (env.XIEGENT_SEARCH_NUDGE ?? "").trim() === "0";

	pi.on("agent_start", () => { misses = 0; });
	pi.on("agent_end", stop);
	pi.on("tool_call", (event) => {
		try {
			if (event?.toolName === CSEARCH) stop();
		} catch { /* leave the call unchanged */ }
	});
	pi.on("tool_result", (event: any, ctx: any) => {
		try {
			if (misses === undefined || off()) return undefined;
			const name = event?.toolName;
			if (name === CSEARCH) {
				stop();
				return undefined;
			}
			const prefix = typeof name === "string" ? EMPTY_PREFIX[name] : undefined;
			if (prefix === undefined || event?.isError || !Array.isArray(event?.content)) return undefined;
			const first = event.content.find((c: any) => c?.type === "text" && typeof c.text === "string");
			if (!first || !first.text.startsWith(prefix)) return undefined;
			if (!insideCwd(event?.input?.path, typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : process.cwd())) return undefined;
			if (++misses !== 2) return undefined;
			stop();
			if (!hasCsearch(pi)) return undefined;
			return { content: [...event.content, { type: "text" as const, text: SEARCH_NUDGE }] };
		} catch {
			return undefined;
		}
	});
}
