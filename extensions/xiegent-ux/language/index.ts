/** One stable, lead-only prompt section. Session history, project files and personal prompts are never edited. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isOrcaWorker, syncOrcaWorkerFromPrompt } from "../../shared/orca-worker.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage, readUiSettings, saveUiLanguage, startUiSession, uiAgentDir, type UiLanguage } from "../../shared/ui-language.ts";

interface CommandUiContext {
	ui: { notify(text: string, level: "info" | "warning" | "error"): void };
}

export const LANGUAGE_SECTION = "xiegent_language";
const languageNames = { ko: "Korean", en: "English" } as const;
export const languageMessages = {
	ko: {
		description: "다음 새 세션의 화면·응답 언어 설정 (en|ko)",
		usage: "현재 세션: {language}. 사용법: /xiegent-language en 또는 /xiegent-language ko",
		saved: "다음 새 세션부터 화면과 응답에 {language} 언어를 사용합니다. 현재 세션은 바뀌지 않습니다.",
		invalid: "xiegent-ui.json을 읽을 수 없어 이번 세션은 {language} 언어를 사용합니다. 설정 파일을 확인하세요.",
		failed: "언어 설정을 저장하지 못했습니다. xiegent-ui.json의 형식, 권한과 동시 변경 여부를 확인하세요.",
		conflict: "개인 APPEND_SYSTEM.md 또는 ~/CLAUDE.md에 상충하는 언어 지침이 있을 수 있습니다. 원본을 직접 확인하세요.",
	},
	en: {
		description: "Set the UI and reply language for the next new session (en|ko)",
		usage: "This session: {language}. Use /xiegent-language en or /xiegent-language ko.",
		saved: "Saved {language} for the UI and replies starting with the next new session. This session is unchanged.",
		invalid: "Cannot read xiegent-ui.json. Using {language} for this session. Check your settings file.",
		failed: "Could not save the language. Check xiegent-ui.json for invalid content, permissions or concurrent edits.",
		conflict: "A private APPEND_SYSTEM.md or ~/CLAUDE.md may specify a conflicting language. Check the original files.",
	},
} as const;

function outputRule(language: UiLanguage): string {
	return "Use " + languageNames[language] + " for user-facing replies and deliverables unless the user explicitly requests another language for that specific output; keep agent-to-agent instructions and reports in English.";
}

// Check only for a likely legacy mandate. Never log the text or put it in the prompt.
// A link is followed once to a regular file and read under the same limits as a plain file:
// a private overlay or a dotfiles checkout links these files, and a link alone is not a conflict.
function hasConflict(agentDir: string, language: UiLanguage): boolean {
	const conflict = language === "en"
		? /(?:answer|reply|respond|user-facing text)[^\n.]{0,48}\bin Korean\b|(?:한국어|한글)로\s*(?:대답|답변|응답)/i
		: /(?:answer|reply|respond|user-facing text)[^\n.]{0,48}\bin English\b|영어로\s*(?:대답|답변|응답)/i;
	for (const file of [path.join(agentDir, "APPEND_SYSTEM.md"), path.join(os.homedir(), "CLAUDE.md")]) {
		try {
			const link = fs.lstatSync(file, { throwIfNoEntry: false });
			if (!link) continue;
			let target = file, info = link;
			if (link.isSymbolicLink()) {
				const managed = fileURLToPath(new URL("../../../config/APPEND_SYSTEM.md", import.meta.url));
				// realpath would silently follow a second link before the regular-file check.
				target = path.resolve(path.dirname(file), fs.readlinkSync(file));
				info = fs.lstatSync(target);
				if (target === managed && info.isFile()) continue;
			}
			if (!info.isFile() || info.nlink !== 1 || info.size > 128 * 1024) return true;
			const fd = fs.openSync(target, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
			try {
				const actual = fs.fstatSync(fd);
				if (!actual.isFile() || actual.dev !== info.dev || actual.ino !== info.ino || actual.size !== info.size) return true;
				const bytes = Buffer.alloc(info.size);
				if (fs.readSync(fd, bytes) !== bytes.length || conflict.test(bytes.toString("utf8"))) return true;
			} finally {
				fs.closeSync(fd);
			}
		} catch {
			return true;
		}
	}
	return false;
}

export default function language(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	let session: ReturnType<typeof startUiSession>["session"] | undefined;
	let registeredLanguage: UiLanguage | undefined;
	const handleCommand = async (args: string, ctx: CommandUiContext) => {
		const active = session?.language ?? getUiLanguage();
		const text = languageMessages[active];
		const requested = args.trim();
		if (requested !== "en" && requested !== "ko") {
			ctx.ui.notify(text.usage.replace("{language}", active), requested ? "warning" : "info");
			return;
		}
		try {
			if (!session?.fingerprint || isOrcaWorker()) throw new Error("No writable lead session");
			saveUiLanguage(session.agentDir, requested, session.fingerprint);
			const saved = readUiSettings(session.agentDir);
			if (saved.language !== requested) throw new Error("UI settings changed");
			session.fingerprint = saved.fingerprint;
		} catch {
			ctx.ui.notify(text.failed, "error");
			return;
		}
		ctx.ui.notify(text.saved.replace("{language}", requested), "info");
	};
	const registerCommand = (locale: UiLanguage) => {
		if (registeredLanguage === locale) return;
		// Pi copies command options at registration. Its per-extension map replaces
		// the same name, and TUI autocomplete rebuilds after session_start.
		pi.registerCommand("xiegent-language", { description: languageMessages[locale].description, handler: handleCommand });
		registeredLanguage = locale;
	};
	registerCommand(getUiLanguage());
	pi.on("session_start", (event, ctx) => {
		const start = startUiSession(uiAgentDir(), ctx?.sessionManager?.getSessionId?.(), event?.reason === "reload", event);
		session = start.session;
		registerCommand(session.language);
		if (session.diagnosticsShown || isOrcaWorker() || !ctx?.hasUI) return;
		session.diagnosticsShown = true;
		const text = languageMessages[session.language];
		if (start.invalid) ctx.ui.notify(text.invalid.replace("{language}", session.language), "warning");
		if (hasConflict(session.agentDir, session.language)) ctx.ui.notify(text.conflict, "warning");
	});
	pi.on("before_agent_start", (event) => {
		const sections = event?.systemPromptOptions?.sections;
		if (!sections) return;
		// Pi rebuilds sections for each run; replace one named section, never inject a message into history.
		if (syncOrcaWorkerFromPrompt("prompt" in event ? event.prompt : undefined)) {
			delete sections[LANGUAGE_SECTION];
			return;
		}
		sections[LANGUAGE_SECTION] = outputRule(session?.language ?? getUiLanguage());
	});
}
