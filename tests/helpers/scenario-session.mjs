// Shared harness for the use-case scenario tests (docs/specs/2026-11-22-usecase-scenario-tests-design.md 3.1):
// a REAL pi session (createAgentSession + AgentSession) + REAL xiegent extension factories + a scripted
// faux model, so a scenario drives the same path a user does instead of hand-fired extension events.
// No stub replaces a pi package or an extension module.
import path from "node:path";

import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxProvider } from "@earendil-works/pi-ai";

import { tmpDir } from "../tmp.mjs";

/** A UI context whose notify/setStatus/setWidget calls are recorded, and whose dialogs answer nothing. */
function recordingUi() {
	const notifies = [];
	const statuses = [];
	const widgets = [];
	return {
		notifies,
		statuses,
		/** `{ key, lines }` per call; `lines` is the string array, `["[component]"]` for a component factory, `undefined` when cleared. */
		widgets,
		notify(message, type) {
			notifies.push({ message: String(message), type });
		},
		setStatus(key, text) {
			statuses.push({ key, text });
		},
		select: async () => undefined,
		confirm: async () => false,
		input: async () => undefined,
		editor: async () => undefined,
		onTerminalInput: () => () => {},
		setWorkingMessage: () => {},
		setWorkingVisible: () => {},
		setWorkingIndicator: () => {},
		setHiddenThinkingLabel: () => {},
		setWidget(key, content) {
			widgets.push({ key, lines: Array.isArray(content) ? content.map(String) : typeof content === "function" ? ["[component]"] : undefined });
		},
		setFooter: () => {},
		setHeader: () => {},
		setTitle: () => {},
		pasteToEditor: () => {},
		setEditorText: () => {},
		getEditorText: () => "",
		addAutocompleteProvider: () => {},
	};
}

/**
 * Starts one scenario.
 *
 * Options:
 * - `factories`: extension factories in load order, `(pi) => void` (the real `default export`s or `(pi) => registerX(pi, env)`).
 * - `tools`: tool names the session exposes, e.g. `["read"]`.
 * - `cwd`: working dir; a fresh temp dir by default (one per scenario, so extension state cannot leak).
 * - `responses`: the faux script, `fauxAssistantMessage(...)` / `fauxToolCall(...)` items in order.
 * - `env`: environment overrides for the run; `undefined` deletes a variable. Restored by `dispose()`.
 * - `sessionStartEvent`: passed to `createAgentSession` (e.g. `{ type: "session_start", reason: "new" }`).
 * - `systemPrompt`: overrides the short test system prompt.
 * - `hasUI`: when `false`, `bindExtensions` omits `uiContext` so `ctx.hasUI` is `false` (headless `pi -p`); default `true`.
 * - `mode`: the extension mode passed to `bindExtensions`; defaults to `"tui"` when `hasUI` is `true` and `"print"` otherwise.
 * Returns `{ session, faux, cwd, ui, errors, prompt, reload, toolResultTexts, customMessages, callCount, lastAssistantText, dispose }`.
 * `ui.notifies`, `ui.statuses`, `ui.widgets` record the UI calls; `errors` collects extension runner errors (bindExtensions onError).
 */
export async function createScenario(options = {}) {
	const { factories = [], tools = [], cwd = tmpDir("xg-scenario-"), responses = [], env = {}, sessionStartEvent, hasUI = true, mode = hasUI ? "tui" : "print", systemPrompt = "You are a test worker." } = options;
	const agentDir = tmpDir("xg-scenario-agent-");

	// Environment overrides are set before any factory runs and restored by dispose().
	const savedEnv = new Map();
	for (const [key, value] of Object.entries(env)) {
		savedEnv.set(key, process.env[key]);
		if (value === undefined) delete process.env[key];
		else process.env[key] = String(value);
	}
	const restoreEnv = () => {
		for (const [key, value] of savedEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		savedEnv.clear();
	};

	let session;
	try {
		const faux = fauxProvider();
		faux.setResponses(responses);
		const modelRuntime = await ModelRuntime.create({ authPath: path.join(agentDir, "auth.json"), modelsPath: path.join(agentDir, "models.json") });
		modelRuntime.registerNativeProvider(faux.provider);

		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			noContextFiles: true,
			systemPrompt,
			extensionFactories: factories,
		});
		await resourceLoader.reload();

		const created = await createAgentSession({
			cwd,
			agentDir,
			model: faux.getModel(),
			thinkingLevel: "off",
			modelRuntime,
			resourceLoader,
			tools,
			sessionManager: SessionManager.inMemory(cwd),
			settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
			...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
		});
		session = created.session;

		const ui = recordingUi();
		const errors = [];
		await session.bindExtensions({ ...(hasUI ? { uiContext: ui } : {}), mode, onError: (error) => errors.push(error) });

		const toolResults = () => session.messages.filter((m) => m.role === "toolResult");
		const textOf = (m) =>
			(m.content ?? [])
				.filter((p) => p.type === "text")
				.map((p) => p.text)
				.join("\n");

		return {
			session,
			faux,
			cwd,
			ui,
			errors,
			/** Sends one user request and waits until the run ends. */
			prompt: (text) => session.prompt(text),
			/** `/reload` in the running session. */
			reload: () => session.reload(),
			/** The text of every tool result, in order. */
			toolResultTexts: () => toolResults().map(textOf),
			/** Every message carrying this custom type (e.g. "xiegent-gate-hint"). */
			customMessages: (customType) => session.messages.filter((m) => m.customType === customType),
			/** Model requests made so far. */
			callCount: () => faux.state.callCount,
			/** The text of the last assistant message, for "the script ran to its end" assertions. */
			lastAssistantText: () => {
				const assistant = session.messages.filter((m) => m.role === "assistant");
				return assistant.length ? textOf(assistant[assistant.length - 1]) : "";
			},
			dispose: () => {
				try {
					session.dispose();
				} finally {
					restoreEnv();
				}
			},
		};
	} catch (error) {
		restoreEnv();
		try {
			session?.dispose();
		} catch {
			/* the original error is the one to report */
		}
		throw error;
	}
}
