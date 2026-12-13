import { contentText, fauxAssistantMessage, fauxProvider, type FauxResponseFactory } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	let sessionStarted = false;
	let currentRunId: string | undefined;
	let successCalls = 0;
	let transientAttempts = 0;

	const sendReady = (runId: string) => {
		if (process.connected) process.send?.({ version: 1, type: "ready", runId });
	};

	const onIpcMessage = (raw: unknown) => {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
		const msg = raw as { version?: unknown; type?: unknown; runId?: unknown };
		if (msg.version !== 1 || msg.type !== "prepare" || typeof msg.runId !== "string" || !msg.runId) return;
		currentRunId = msg.runId;
		if (sessionStarted) sendReady(currentRunId);
	};

	if (process.send) process.on("message", onIpcMessage);
	pi.on("session_start", () => {
		sessionStarted = true;
		if (currentRunId) sendReady(currentRunId);
	});
	pi.on("session_shutdown", () => {
		process.off("message", onIpcMessage);
	});

	const faux = fauxProvider({
		provider: "synth-managed",
		models: [{ id: "probe-1" }, { id: "probe-fallback" }],
	});
	const respond: FauxResponseFactory = (context) => {
		let prompt = "";
		for (let i = context.messages.length - 1; i >= 0; i--) {
			const message = context.messages[i];
			if (message.role !== "user") continue;
			prompt = contentText(message.content, "\n");
			break;
		}
		if (prompt.includes("SCENARIO:exhausted")) {
			if (process.connected && currentRunId) {
				process.send?.({ version: 1, runId: currentRunId, retryable: false, reason: "exhausted" });
			}
			return fauxAssistantMessage([], { stopReason: "error", errorMessage: "generation_stopped" });
		}
		if (prompt.includes("SCENARIO:transient-retry")) {
			transientAttempts++;
			if (transientAttempts === 1) {
				return fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 Service Unavailable" });
			}
			return fauxAssistantMessage(`SYNTH_TRANSIENT_RECOVERED:${transientAttempts}`);
		}
		successCalls++;
		return fauxAssistantMessage(`SYNTH_OK:${successCalls}:${currentRunId ?? "unmanaged"}`);
	};
	// Two calls cover either warm reuse or the transient error followed by a retry.
	faux.setResponses([respond, respond]);
	pi.registerProvider(faux.provider);
}
