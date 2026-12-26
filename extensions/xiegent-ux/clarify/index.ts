import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetOrcaWorker, syncOrcaWorkerFromPrompt } from "../../shared/orca-worker.ts";
import { isShortAnswer } from "../../shared/short-answer.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { getUiLanguage } from "../../shared/ui-language.ts";

const DEFAULT_DESIGN_DIR = "docs/specs";

interface ClarifyConfig {
	designDir: string;
}

// Keep the legacy marker exclusion for the git-lifecycle prompt filter.
export function isEligiblePrompt(prompt: string, messageType?: string): boolean {
	if (messageType !== "user") return false;
	const trimmed = prompt.trim();
	if (trimmed.startsWith("/")) return false;
	if (trimmed.startsWith("<")) return false;
	if (trimmed.includes("[xiegent-clarify]")) return false;
	if (isShortAnswer(prompt)) return false;
	return true;
}

// config/xiegent-clarify.json(에이전트 디렉터리)을 읽는다. 없거나 깨졌으면 기본값을 쓴다.
function loadClarifyConfig(): ClarifyConfig {
	const dir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(path.join(dir, "xiegent-clarify.json"), "utf8"));
		const record = (typeof parsed === "object" && parsed !== null ? parsed : {}) as {
			designDir?: unknown;
		};
		const designDir =
			typeof record.designDir === "string" && record.designDir.length > 0 ? record.designDir : DEFAULT_DESIGN_DIR;
		return { designDir };
	} catch {
		return { designDir: DEFAULT_DESIGN_DIR };
	}
}

export default function xiegentClarify(pi: ExtensionAPI): void {
	if (taskDepth() >= 1) return;
	const { designDir } = loadClarifyConfig();
	pi.on("session_start", (event, ctx) => {
		if (event?.reason !== "reload") resetOrcaWorker(process.env, ctx?.sessionManager?.getBranch?.());
	});
	// A first prompt typed while an injected notice's run is going is queued into that run: no before_agent_start follows.
	pi.on("input", (event) => {
		if (event.streamingBehavior !== undefined && event.source !== "extension") syncOrcaWorkerFromPrompt(event.text, process.env, true);
	});
	pi.on("before_agent_start", (event) => {
		// A user message with only an image has no text, but it is the first prompt.
		syncOrcaWorkerFromPrompt("prompt" in event ? event.prompt : "", process.env, event.messageType === "user" ? true : undefined);
	});
	pi.registerCommand("clarify", {
		description: "Clarify the request with the agent until it is clear",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text) {
				ctx.ui.notify(getUiLanguage() === "en" ? "Add the request after /clarify." : "/clarify 뒤에 요청 내용을 입력하세요.", "info");
				return;
			}
			pi.sendUserMessage([
				"Clarify the request below. Read the repository first.",
				"Ask only about choices that are hard to reverse or change the result. Use ask_user for 1-4 questions per round, with the recommended option first. State the defaults used for everything else.",
				"A skipped or missing answer is not approval to publish, deploy, delete, pay or send anything externally.",
				"For project-size work, write the agreed answers under '## Clarifications' in the design document and wait for approval before writing product code.",
				`\nDesign doc path: ${designDir}/YYYY-MM-DD-<slug>-design.md`,
				`\nRequest: ${text}`,
			].join("\n"));
		},
	});
}
