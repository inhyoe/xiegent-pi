/**
 * Xiegent design-gate: design in Figma first, the user approves, then frontend code.
 *
 * Edits/writes to design files (globs in <root>/.pi/design-gate.json) are blocked
 * until the USER approves: the user types the approve/skip phrase in chat, or picks
 * it via ask_user, in the main session. The approval lives in this process's env
 * (ENV_KEY), not in a file: v1's file could be forged from bash by splitting the
 * guarded string. Bash runs in a child process and cannot change this env, and
 * sub-agents spawned afterwards inherit it. The gate config and this extension's
 * source are gated too. `XIEGENT_DESIGN_GATE=off` disables it. Handlers never
 * throw (fail-open).
 */
import { getUiLanguage } from "../../shared/ui-language.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	DEFAULTS,
	ENV_KEY,
	answerFromAskUser,
	blockReason,
	decodeApproval,
	encodeApproval,
	isDesignPath,
	isProtectedFileIdentity,
	isProtectedPath,
	loadConfig,
	parseApproval,
	parseApprovalExact,
} from "./gate.ts";
import type { DesignGateConfig } from "./gate.ts";
import { isOff } from "../../shared/flags.ts";
import { isChild } from "../../shared/task-env.ts";

const off = (): boolean => isOff("XIEGENT_DESIGN_GATE");

const TELEGRAM_PREFIX = "[telegram] ";

/**
 * Text from extension-sourced input that may count as an approval. Only the Telegram
 * bridge's turns qualify: the input must start with "[telegram] " and the rest of that
 * first line, trimmed, must be exactly a phrase. Anything else from extensions is ignored.
 */
export function telegramApprovalText(text: string): string | undefined {
	if (!text.startsWith(TELEGRAM_PREFIX)) return undefined;
	const line = text.slice(TELEGRAM_PREFIX.length).split("\n", 1)[0].trim();
	return line === "" ? undefined : line;
}

const mainSession = (): boolean => !isChild();

/** Record a user approval found in text; main session only. */
function recordApproval(text: string, cwd: string): void {
	const found = loadConfig(cwd);
	const config: DesignGateConfig = found?.config ?? { paths: [] };
	const approval = parseApproval(text, config, Date.now());
	if (approval) process.env[ENV_KEY] = encodeApproval(approval);
}

export default function xiegentDesignGate(pi: ExtensionAPI): void {
	// Only approvals made in this session count: drop any inherited from the
	// shell that started a top-level pi.
	try {
		if (mainSession()) delete process.env[ENV_KEY];
	} catch {
		// Fail open.
	}

	pi.on("input", (event: any, ctx: any) => {
		try {
			if (off() || !mainSession()) return { action: "continue" };
			const raw = typeof event?.text === "string" ? event.text : "";
			if (event?.source === "extension") {
				const line = telegramApprovalText(raw);
				if (line !== undefined) {
					const cwd = ctx?.cwd ?? process.cwd();
					const config: DesignGateConfig = loadConfig(cwd)?.config ?? { paths: [] };
					if (parseApprovalExact(line, config, Date.now())) recordApproval(line, cwd);
				}
				return { action: "continue" };
			}
			if (raw !== "") recordApproval(raw, ctx?.cwd ?? process.cwd());
		} catch {
			// Fail open.
		}
		return { action: "continue" };
	});

	pi.on("tool_result", (event: any, ctx: any) => {
		try {
			if (off() || !mainSession()) return undefined;
			if (typeof event?.toolName !== "string" || !event.toolName.includes("ask_user")) return undefined;
			if (event?.isError) return undefined;
			const content = event?.content;
			let resultText = "";
			if (typeof content === "string") {
				resultText = content;
			} else if (Array.isArray(content)) {
				resultText = content
					.filter((p: any) => p != null && typeof p === "object" && p.type === "text" && typeof p.text === "string")
					.map((p: any) => p.text as string)
					.join("\n");
			}
			const answer = answerFromAskUser(resultText);
			if (answer !== undefined && answer !== "") recordApproval(answer, ctx?.cwd ?? process.cwd());
		} catch {
			// Fail open.
		}
		return undefined;
	});

	pi.on("tool_call", (event: any, ctx: any) => {
		try {
			if (off()) return undefined;
			const toolName = event?.toolName;
			if (toolName !== "edit" && toolName !== "write") return undefined;
			const p = event?.input?.path;
			if (typeof p !== "string" || p === "") return undefined;
			const cwd: string = ctx?.cwd ?? process.cwd();
			const absTarget = path.resolve(cwd, p);
			// A link, or a differently cased spelling, of a protected file still
			// resolves to that file: check its real path too. A target that does not
			// exist yet (a new file) has no link to resolve.
			let realTarget: string | undefined;
			try {
				realTarget = fs.realpathSync.native(absTarget).split(path.sep).join("/");
			} catch {
				realTarget = undefined;
			}
			const found = loadConfig(cwd);
			// The config file's own path is only known here (loadConfig result root).
			const configPath = found === undefined ? undefined : path.join(found.root, ".pi", "design-gate.json");
			const base = found?.root ?? cwd;
			const rel = path.relative(base, absTarget).split(path.sep).join("/");
			const relCwd = path.relative(cwd, absTarget).split(path.sep).join("/");
			const gated =
				(found !== undefined && isDesignPath(found.config, rel)) ||
				isProtectedPath(rel) ||
				isProtectedPath(relCwd) ||
				isProtectedPath(absTarget.split(path.sep).join("/")) ||
				(realTarget !== undefined && isProtectedPath(realTarget)) ||
				isProtectedFileIdentity(absTarget, configPath);
			if (!gated) return undefined;
			if (decodeApproval(process.env[ENV_KEY], Date.now())) return undefined;
			const config: DesignGateConfig = found?.config ?? { paths: [], figmaPage: DEFAULTS.figmaPage };
			return { block: true, reason: blockReason(rel, config, getUiLanguage()) };
		} catch {
			return undefined;
		}
	});
}
