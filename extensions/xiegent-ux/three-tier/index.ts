/**
 * 3계층 규칙 (three-tier rule), docs/specs/2026-11-29-agy-pi-split.md D4 and P2.
 *
 * config/three-tier.md tells the pi lead when to stay on T1 (its own `task` children) and when to start
 * an Orca worker: T2 `claude` following `~/.claude/agents/<role>.md`, or T3 `antigravity`. On every
 * before_agent_start the lead gets that text in the `<three_tier>` system-prompt section, followed by one
 * line naming which T2 role files exist, so a role whose file is missing falls back to T1. The Xiegent-Agy
 * plugin writes those files; Xiegent-Pi only reads them and never ships or writes them.
 *
 * Lead in Orca pane only (mode B):
 * - task children never load it (extensions/child-entry.ts does not list it), and the factory returns
 *   at once when PI_TASK_DEPTH >= 1;
 * - XIEGENT_THREE_TIER=off registers nothing;
 * - only mode B (an interactive lead started in an Orca pane/tab/worktree, not mode C Orca worker or
 *   mode D bot session; shared/orca-worker.ts `resolveExecutionMode`) receives `<three_tier>`; modes A
 *   (outside Orca), C (Orca worker), and D (bot session, per agy-dual-mode-design.md) get no section
 *   and any section left from an earlier turn is removed.
 *
 * Prompt cache: the rule file is re-read only when its mtime or size changes and the role line only when
 * the role files change, so the section stays byte-identical across turns. A missing or unreadable rule
 * file means no section (guidance only: failures never block a run). Role names come from a fixed list,
 * never from directory entries, so a crafted file name cannot reach the prompt.
 *
 * No pi runtime imports, so tests import this module directly and pass `file`, `agentsDir` and `env`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isOff } from "../../shared/flags.ts";
import { isOrcaInstalled } from "../../shared/orca-install.ts";
import { resolveExecutionMode, syncOrcaWorkerFromPrompt } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";

/** Tag name of the system-prompt section (pi wraps `sections` entries in XML tags named by the key). */
export const THREE_TIER_SECTION = "three_tier";

/** The rule file shipped in this repo: <repo>/config/three-tier.md. */
const DEFAULT_RULE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "config", "three-tier.md");

/** Characters kept from the rule file. The file is ours; the cap only bounds a bad edit (a test keeps the real file under it). */
export const MAX_RULE_CHARS = 6000;

/** The xiegent roles (extensions/xiegent-task/agents/<role>.md); a T2 role file counts only under one of these names. */
export const ROLES: readonly string[] = [
	"planner",
	"backend",
	"frontend",
	"designer",
	"reviewer",
	"security-reviewer",
	"debugger",
	"explore",
	"librarian",
	"devops",
	"qa",
];

/** Rule text as injected: HTML comments dropped, line endings normalized, blank runs collapsed, trimmed, capped. */
export function ruleText(src: string): string {
	const text = src
		.replace(/\r\n?/g, "\n")
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
	return text.length > MAX_RULE_CHARS ? text.slice(0, MAX_RULE_CHARS) : text;
}

/** Roles (in ROLES order) whose `<role>.md` is a regular file in agentsDir; none when the dir is missing. */
export function presentRoleFiles(agentsDir: string): string[] {
	return ROLES.filter((role) => {
		try {
			return fs.statSync(path.join(agentsDir, `${role}.md`)).isFile();
		} catch {
			return false;
		}
	});
}

/** The last line of the section: which roles may run as T2, and that every other role stays on T1. */
export function roleFileLine(present: readonly string[]): string {
	if (present.length === 0) {
		return "T2 role files: none found in ~/.claude/agents/ (the Xiegent-Agy plugin writes them; Xiegent-Pi does not), so run every role as T1 `task` and start no T2 `claude` worker.";
	}
	return `T2 role files present in ~/.claude/agents/: ${present.join(", ")}. Any other role runs as T1 \`task\`.`;
}

/** Section text: the rule, a blank line, the role-file line. */
function threeTierSection(rule: string, present: readonly string[]): string {
	return `${rule}\n\n${roleFileLine(present)}`;
}

interface PiLike {
	on(event: string, handler: (event: any, ctx: any) => unknown): unknown;
}

export interface ThreeTierOptions {
	/** Rule file (default: config/three-tier.md in this repo). */
	file?: string;
	/** Where the T2 role files live (default: ~/.claude/agents). */
	agentsDir?: string;
	env?: NodeJS.ProcessEnv;
	/** Override for whether the `orca` executable is installed (default: isOrcaInstalled(env)). */
	orcaInstalled?: () => boolean;
}

/**
 * Registers the before_agent_start handler that sets `<three_tier>` only in an Orca pane lead session (mode B)
 * when `orca` is installed, and removes any stale section otherwise (modes A, C, D, or missing `orca`).
 * Registers nothing in a task child or when XIEGENT_THREE_TIER=off.
 */
export function registerThreeTier(pi: PiLike, opts: ThreeTierOptions = {}): void {
	const env = opts.env ?? process.env;
	if (isOff("XIEGENT_THREE_TIER", env) || taskDepth(env) >= 1) return;
	const file = opts.file ?? DEFAULT_RULE_FILE;
	const agentsDir = opts.agentsDir ?? path.join(os.homedir(), ".claude", "agents");
	const orcaInstalled = opts.orcaInstalled ?? (() => isOrcaInstalled(env));
	let cache: { key: string; rule: string } | undefined;
	const loadRule = (): string => {
		try {
			const st = fs.statSync(file);
			const key = `${st.mtimeMs}:${st.size}`;
			if (cache?.key !== key) {
				const workers = path.resolve(path.dirname(file), "three-tier-workers.md").split(path.sep).join("/");
				const rule = ruleText(fs.readFileSync(file, "utf8").replaceAll("{{WORKERS_FILE}}", () => workers));
				cache = { key, rule };
			}
			return cache.rule;
		} catch {
			cache = undefined;
			return "";
		}
	};
	pi.on("before_agent_start", (event) => {
		try {
			const sections = event?.systemPromptOptions?.sections;
			if (!sections || typeof sections !== "object") return;
			const worker = syncOrcaWorkerFromPrompt(event?.prompt, env);
			if (resolveExecutionMode({ env, firstMessageWorker: () => worker }) !== "B" || !orcaInstalled()) {
				delete sections[THREE_TIER_SECTION];
				return;
			}
			const rule = loadRule();
			if (rule) sections[THREE_TIER_SECTION] = threeTierSection(rule, presentRoleFiles(agentsDir));
			else delete sections[THREE_TIER_SECTION];
		} catch {
			/* guidance only: a failure here must never stop the run */
		}
	});
}

/** xiegent-ux group entry. */
export default function threeTier(pi: PiLike): void {
	registerThreeTier(pi);
}
