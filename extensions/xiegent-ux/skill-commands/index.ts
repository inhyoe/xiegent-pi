/**
 * `/<skill>` for this package's skills (private design notes 2.6, U5, X4).
 *
 * Xiegent-Agy calls a skill `/<name>`; pi calls it `/skill:<name>`. Every skill folder in this package's
 * `skills/` gets an extension command with the skill's own name, so `/retro` works on both. The command
 * does what typing `/skill:<name> <args>` does: `pi.sendUserMessage("/skill:<name> <args>",
 * { expandPromptTemplates: true })` expands the skill. While an agent run streams (`ctx.signal` set) it is
 * sent with `deliverAs: "steer"`, like a typed `/skill:` line; pi 1.4.0 and 1.5.0 `prompt()` expand the skill
 * before the streaming check, so the steered text is the expanded skill (pi's extensions.md says a
 * `deliverAs` message is not expanded; the code does expand it, so recheck this on a pi upgrade). Busy
 * without a run (a compaction) waits for idle first: pi refuses a prompt during compaction, and the
 * interactive editor holds a typed `/skill:` line until it ends.
 *
 * Not aliased: skills that already have their own command in this package (OWN_COMMAND_SKILLS: `/clarify`,
 * `/colab-gpu`, `/xiegent-setup`), and optional skills omitted from the root manifest `pi.skills`. A second
 * command with the same name would make pi rename both to `/<name>:1` and `:2`.
 *
 * One difference from typing `/skill:<name>` remains: `input` handlers see source "extension", so the typed
 * line is not recorded as interactive input (handoff notes, memory consent receipts). The skill text, the
 * arguments and `before_agent_start` (messageType "user") are the same.
 *
 * Lead only: task children get no user commands. Off: XIEGENT_SKILL_COMMANDS=off. Handlers never throw.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOff } from "../../shared/flags.ts";
import { taskDepth } from "../../shared/task-env.ts";

/** Skills with their own command in this package (clarify/index.ts, colab-status/index.ts, role-model-recommend.ts). */
export const OWN_COMMAND_SKILLS: ReadonlySet<string> = new Set(["clarify", "colab-gpu", "xiegent-setup"]);

/** The Agent Skills name rule (lowercase letters, digits, hyphens; at most 64). */
const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
const DESCRIPTION_MAX = 200;

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const DEFAULT_SKILLS_DIR = path.join(PACKAGE_ROOT, "skills");
const ROOT_MANIFEST_PATH = path.join(PACKAGE_ROOT, "package.json");

export interface SkillAlias {
	name: string;
	description: string;
}

/** The frontmatter `description:` of a SKILL.md (one line, quotes stripped), or "" when there is none. */
export function skillDescription(text: string): string {
	const normalized = text.replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---\n")) return "";
	const end = normalized.indexOf("\n---", 4);
	if (end < 0) return "";
	const match = /^description:[ \t]*(.*)$/m.exec(normalized.slice(4, end));
	if (!match) return "";
	let value = match[1].trim();
	if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) value = value.slice(1, -1);
	return value.length > DESCRIPTION_MAX ? `${value.slice(0, DESCRIPTION_MAX - 1)}…` : value;
}

function manifestSkillAliases(manifestPath: string = ROOT_MANIFEST_PATH): SkillAlias[] {
	let entries: unknown;
	try {
		const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as { pi?: { skills?: unknown } } | null;
		entries = raw?.pi?.skills;
	} catch {
		return [];
	}
	if (!Array.isArray(entries)) return [];
	const packageRoot = path.dirname(manifestPath);
	const skillsRoot = path.join(packageRoot, "skills");
	const seen = new Set<string>();
	const aliases: SkillAlias[] = [];
	for (const entry of entries) {
		if (typeof entry !== "string") continue;
		const resolved = path.resolve(packageRoot, entry);
		const rel = path.relative(skillsRoot, resolved);
		if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
		const parts = rel.split(path.sep);
		if (parts.length !== 2 || parts[1] !== "SKILL.md") continue;
		const name = parts[0];
		if (!SKILL_NAME.test(name) || OWN_COMMAND_SKILLS.has(name) || seen.has(name)) continue;
		let text: string;
		try {
			text = fs.readFileSync(resolved, "utf8");
		} catch {
			continue;
		}
		seen.add(name);
		aliases.push({ name, description: skillDescription(text) || `/skill:${name}` });
	}
	return aliases.sort((a, b) => a.name.localeCompare(b.name));
}

/** The package skills that get a `/<name>` command, sorted by name. Uses root `pi.skills` allowlist by default. */
export function skillAliases(skillsDir?: string): SkillAlias[] {
	if (skillsDir === undefined || path.resolve(skillsDir) === DEFAULT_SKILLS_DIR) {
		return manifestSkillAliases();
	}
	let entries: fs.Dirent[];
	try {
		entries = fs.readdirSync(skillsDir, { withFileTypes: true });
	} catch {
		return [];
	}
	const aliases: SkillAlias[] = [];
	for (const entry of entries) {
		if (!entry.isDirectory() || !SKILL_NAME.test(entry.name) || OWN_COMMAND_SKILLS.has(entry.name)) continue;
		let text: string;
		try {
			text = fs.readFileSync(path.join(skillsDir, entry.name, "SKILL.md"), "utf8");
		} catch {
			continue;
		}
		aliases.push({ name: entry.name, description: skillDescription(text) || `/skill:${entry.name}` });
	}
	return aliases.sort((a, b) => a.name.localeCompare(b.name));
}

/** The line a user would type for the same skill call. */
export function skillCommandText(name: string, args: unknown): string {
	const rest = typeof args === "string" ? args.trim() : "";
	return rest ? `/skill:${name} ${rest}` : `/skill:${name}`;
}

export interface SkillCommandsOptions {
	env?: NodeJS.ProcessEnv;
	skillsDir?: string;
}

interface PiLike {
	registerCommand(name: string, command: { description: string; handler: (args: string, ctx: any) => Promise<void> }): unknown;
	sendUserMessage(text: string, options?: { expandPromptTemplates?: boolean; deliverAs?: "steer" | "followUp" }): unknown;
	/** Slash commands of the session; skills are named `skill:<name>`. */
	getCommands(): ReadonlyArray<{ name?: unknown } | null | undefined>;
}

export function registerSkillCommands(pi: PiLike, opts: SkillCommandsOptions = {}): string[] {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1 || isOff("XIEGENT_SKILL_COMMANDS", env)) return [];
	const aliases = skillAliases(opts.skillsDir);
	for (const { name, description } of aliases) {
		pi.registerCommand(name, {
			description,
			handler: async (args, ctx) => {
				try {
					// A skill filtered out by the user's settings has no `skill:<name>`; typed `/skill:<name>` would
					// then reach the model as plain text, so say so instead of sending it.
					if (!pi.getCommands().some((command) => command?.name === `skill:${name}`)) {
						ctx.ui.notify(`스킬 ${name}이(가) 이 세션에 없습니다 (/skill:${name}도 같습니다).`, "warning");
						return;
					}
					const text = skillCommandText(name, args);
					if (ctx.isIdle()) {
						pi.sendUserMessage(text, { expandPromptTemplates: true });
					} else if (ctx.signal !== undefined) {
						// An agent run is streaming: steer, as a typed `/skill:` line does.
						pi.sendUserMessage(text, { expandPromptTemplates: true, deliverAs: "steer" });
					} else {
						// Busy without a run (a compaction, a retry wait): pi refuses a prompt during compaction, and a
						// typed `/skill:` line is held until it ends, so wait for idle and send it then.
						await ctx.waitForIdle();
						pi.sendUserMessage(text, { expandPromptTemplates: true });
					}
				} catch {
					try {
						ctx.ui.notify(`/${name} 실행 중 오류가 났습니다. /skill:${name}으로 다시 시도하세요.`, "error");
					} catch {
						/* a stale ctx never breaks the command */
					}
				}
			},
		});
	}
	return aliases.map((alias) => alias.name);
}

/** xiegent-ux group entry. */
export default function skillCommands(pi: ExtensionAPI): void {
	registerSkillCommands(pi);
}
