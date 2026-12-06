/**
 * Claude Code-style agent navigator for Requirement 3 (2단계) of
 * docs/specs/2026-11-15-reviewer-row-session-view-design.md.
 *
 * - AgentListComponent: replaces the editor slot when ↓ is pressed on an empty editor with >=1 live/recent agent.
 *   Top row is `리드`, followed by agents in the same order as the bottom widget (reviewers indented with `↳`).
 * - FullScreenAgentView: full-screen overlay (width 100%, height = terminal rows) showing:
 *   top header line (role · id · model · status · elapsed), middle live transcript (auto-following tail,
 *   ↑/↓/PgUp/PgDn/wheel scrolling), and bottom agent bar (`리드` + all agents, current highlighted, ←/→/Tab/Shift+Tab
 *   and mouse click switching).
 *   The transcript is drawn with pi's chat components when index.ts hands them in (`native`, Requirements 5-7 of
 *   docs/specs/2026-11-15-agent-view-native-render-design.md); without them (a host that lacks the exports) it is
 *   the plain-text form of `loadTranscript`.
 * - Strictly read-only: never writes files and never sends input to children.
 *
 * No @earendil-works/* imports: index.ts passes truncateToWidth, optional matchesKey and the pi chat components in.
 */
import { type ChildState, isDone } from "./child-run.ts";
import { type Fg, elapsed, statusIcon, tps } from "./render.ts";
import {
	MAX_TOOL_ARG_CHARS,
	MAX_VIEW_LINES,
	MSG_NO_SESSION,
	type NativeRecord,
	type NativeViewOptions,
	type SessionViewLoadResult,
	WIDGET_SPINNER,
	createNativeRecord,
	loadSessionViewLines,
	sanitizeTerminalText,
} from "./session-view.ts";

export const SESSION_REFRESH_MS = 1000;

export interface NavigableAgent {
	id: string;
	target: string;
	label: string;
	isReviewer: boolean;
	state: ChildState;
	round?: number;
	maxRounds?: number;
	waiting?: boolean;
}

export interface AgentListResult {
	kind: "close" | "select";
	agentId?: string;
}

export interface NavMouseEvent {
	type: string;
	button?: string;
	x: number;
	y: number;
	wheelDelta?: number;
}

export interface NavComponent {
	render(width: number): string[];
	handleInput(data: string): void;
	handleMouse?(event: NavMouseEvent): { handled?: boolean; render?: boolean } | undefined;
	invalidate(): void;
	dispose(): void;
}

export type KeyMatcher = (data: string, keyId: string) => boolean;
export type WidthMeasurer = (text: string) => number;

function isWideCodePoint(cp: number): boolean {
	return (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3040 && cp <= 0x33ff) ||
		(cp >= 0x3400 && cp <= 0x4dbf) ||
		(cp >= 0x4e00 && cp <= 0x9fff) ||
		(cp >= 0xa960 && cp <= 0xa97c) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6b) ||
		(cp >= 0xff01 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faff) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	);
}

export function fallbackVisibleWidth(text: string): number {
	const stripped = String(text ?? "")
		.replace(/\x1b\][^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)?/g, "")
		.replace(/\x1b\[[\x30-\x3f]*[\x20-\x2f]*[\x40-\x7e]/g, "");
	let w = 0;
	for (const ch of stripped) {
		const cp = ch.codePointAt(0) ?? 0;
		if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f)) continue;
		if (/^\p{Mn}|\p{Me}|\p{Cf}$/u.test(ch)) continue;
		w += isWideCodePoint(cp) ? 2 : 1;
	}
	return w;
}

const LEGACY_KEYS: Record<string, readonly string[]> = {
	down: ["\x1b[B", "\x1bOB", "\x1b[1;1B", "\x1b[57420u"],
	up: ["\x1b[A", "\x1bOA", "\x1b[1;1A", "\x1b[57419u"],
	right: ["\x1b[C", "\x1bOC", "\x1b[1;1C", "\x1b[57418u"],
	left: ["\x1b[D", "\x1bOD", "\x1b[1;1D", "\x1b[57417u"],
	enter: ["\r", "\n", "\x1bOM", "\x1b[13u", "\x1b[57414u"],
	escape: ["\x1b", "\x1b[27u"],
	tab: ["\t", "\x1b[9u"],
	"shift+tab": ["\x1b[Z", "\x1b[9;2u"],
	pageUp: ["\x1b[5~", "\x1b[5;1~", "\x1b[57421u"],
	pageDown: ["\x1b[6~", "\x1b[6;1~", "\x1b[57422u"],
};

export function matchNavKey(
	data: string,
	keyId: string,
	opts?: { matchesKey?: KeyMatcher; keybindings?: { matches?: (d: string, id: string) => boolean } },
	keybindingIds?: readonly string[],
): boolean {
	if (keybindingIds && opts?.keybindings?.matches) {
		for (const kb of keybindingIds) {
			if (opts.keybindings.matches(data, kb)) return true;
		}
	}
	if (opts?.matchesKey) {
		if (opts.matchesKey(data, keyId)) return true;
	}
	const seqs = LEGACY_KEYS[keyId];
	return seqs ? seqs.includes(data) : false;
}

function summarizeLiveArgs(rawArgs: unknown): string {
	if (rawArgs === undefined || rawArgs === null) return "";
	let serialized: string;
	try {
		serialized = typeof rawArgs === "string" ? sanitizeTerminalText(rawArgs) : JSON.stringify(rawArgs);
	} catch {
		serialized = sanitizeTerminalText(rawArgs);
	}
	const clean = sanitizeTerminalText(serialized).replace(/\s+/g, " ").trim();
	if (!clean || clean === "{}") return "";
	return clean.length > MAX_TOOL_ARG_CHARS ? `${clean.slice(0, MAX_TOOL_ARG_CHARS)}...` : clean;
}

function hasContiguousLines(haystack: string[], needle: string[]): boolean {
	if (needle.length === 0) return true;
	if (needle.length > haystack.length) return false;
	const first = needle[0]!;
	for (let i = 0; i <= haystack.length - needle.length; i++) {
		if (haystack[i] !== first) continue;
		let matched = true;
		for (let j = 1; j < needle.length; j++) {
			if (haystack[i + j] !== needle[j]) {
				matched = false;
				break;
			}
		}
		if (matched) return true;
	}
	return false;
}

/**
 * Loads the transcript lines for an agent:
 * - If the session file does not exist (or session storage is off), returns [MSG_NO_SESSION].
 * - Otherwise reads the session file (via loadSessionViewLines) and appends any live streaming
 *   ChildState.items (assistant text / tool calls) not already reflected in the file lines.
 */
export function buildAgentTranscriptLines(
	state: ChildState | undefined,
	sessionFile: string | undefined,
	opts?: { maxBytes?: number; maxLines?: number },
): SessionViewLoadResult {
	const fileRes = loadSessionViewLines(sessionFile, opts);
	if (fileRes.status !== "ok") return fileRes;
	const lines = [...fileRes.lines];
	if (state && !isDone(state) && state.items.length > 0) {
		let emittedAssistantHeader = false;
		for (const item of state.items) {
			if (item.type === "text") {
				const clean = sanitizeTerminalText(item.text);
				if (!clean.trim()) continue;
				const formattedLines = clean.split("\n").map((l) => `  ${l}`);
				if (hasContiguousLines(fileRes.lines, formattedLines)) continue;
				if (!emittedAssistantHeader) {
					lines.push("[assistant]");
					emittedAssistantHeader = true;
				}
				for (const l of formattedLines) lines.push(l);
			} else if (item.type === "tool") {
				const name = sanitizeTerminalText(item.name).replace(/\n/g, " ").trim() || "tool";
				const summary = summarizeLiveArgs(item.args);
				const formatted = summary ? `  → ${name} ${summary}` : `  → ${name}`;
				if (fileRes.lines.includes(formatted)) continue;
				if (!emittedAssistantHeader) {
					lines.push("[assistant]");
					emittedAssistantHeader = true;
				}
				lines.push(formatted);
			}
		}
	}
	const maxLines = opts?.maxLines ?? MAX_VIEW_LINES;
	if (lines.length > maxLines && maxLines >= 2) {
		const kept = lines.slice(-(maxLines - 1));
		const omitted = lines.length - kept.length;
		return { status: "ok", lines: [`… 이전 ${omitted}줄 생략`, ...kept] };
	}
	return { status: "ok", lines };
}

function formatAgentRowLabel(a: NavigableAgent, fg: Fg, frame: number, now: number): string {
	const s = a.state;
	const icon = a.waiting ? fg("muted", "○") : isDone(s) ? statusIcon(s, fg) : fg("accent", WIDGET_SPINNER[frame % WIDGET_SPINNER.length]);
	const prefix = a.isReviewer ? "  ↳ " : " ";
	const model = s.model ? `(${sanitizeTerminalText(s.model)}${s.thinking ? `:${sanitizeTerminalText(s.thinking)}` : ""})` : "";
	const name = a.isReviewer ? "reviewer" : sanitizeTerminalText(s.label).replace(/\s+/g, " ").trim();
	const parts: string[] = [
		fg("text", name),
		fg("muted", `${sanitizeTerminalText(a.target)}${model}`),
		fg("muted", sanitizeTerminalText(a.id)),
	];
	if (a.isReviewer && a.round !== undefined && a.maxRounds !== undefined && !a.waiting) {
		parts.push(fg("accent", `r${a.round}/${a.maxRounds}`));
	}
	if (!isDone(s)) {
		if (s.status === "queued") {
			if (s.failures > 0) parts.push(fg("warning", `failed ${s.failures}`), fg("warning", "retrying"));
			else parts.push(fg("muted", "queued"));
		} else {
			if (s.usage.toolCalls > 0) parts.push(fg("muted", `${s.usage.toolCalls} tools`));
			if (s.failures > 0) parts.push(fg("muted", `retried ${s.failures}`));
		}
	} else if (a.waiting) {
		parts.push(fg("muted", a.round !== undefined && a.maxRounds !== undefined ? `waiting r${a.round}/${a.maxRounds}` : "waiting"));
	} else {
		parts.push(s.status === "completed" ? fg("success", "done") : fg(s.status === "cancelled" ? "muted" : "error", s.status));
	}
	const rate = tps(s.usage);
	if (rate) parts.push(fg("muted", rate));
	const e = elapsed(s, now);
	if (e) parts.push(fg("muted", e));
	return `${prefix}${icon} ${parts.join(fg("muted", " · "))}`;
}

export interface AgentListOptions {
	getAgents: () => NavigableAgent[];
	tui: { requestRender?: () => void } | undefined;
	theme: { fg?: (c: string, s: string) => string; bold?: (s: string) => string } | undefined;
	keybindings: { matches?: (d: string, id: string) => boolean } | undefined;
	done: (res: AgentListResult) => void;
	truncateToWidth: (text: string, width: number) => string;
	matchesKey?: KeyMatcher;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
}

/**
 * Non-overlay inline selector rendered in the editor slot:
 * Row 0 = `리드`
 * Rows 1..N = agents in widget order (reviewers indented with `↳`)
 */
export function createAgentListComponent(opts: AgentListOptions): NavComponent {
	const fg: Fg = typeof opts.theme?.fg === "function" ? opts.theme.fg.bind(opts.theme) : (_c, s) => s;
	const bold = typeof opts.theme?.bold === "function" ? opts.theme.bold.bind(opts.theme) : (s: string) => s;
	const nowFn = opts.now ?? (() => Date.now());
	const setTimer =
		opts.setTimer ??
		((fn: () => void, ms: number) => {
			const h = setTimeout(fn, ms);
			(h as { unref?: () => void }).unref?.();
			return h;
		});
	const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

	let selectedIndex = 0;
	let disposed = false;
	let timerHandle: unknown;

	type ListEntry = { kind: "lead" } | { kind: "agent"; agent: NavigableAgent };
	const entries = (): ListEntry[] => [{ kind: "lead" }, ...opts.getAgents().map((agent): ListEntry => ({ kind: "agent", agent }))];

	const clampSelection = (list: ListEntry[]): void => {
		if (selectedIndex >= list.length) selectedIndex = Math.max(0, list.length - 1);
		if (selectedIndex < 0) selectedIndex = 0;
	};

	const armRefresh = (): void => {
		if (disposed || timerHandle !== undefined) return;
		const hasRunning = opts.getAgents().some((a) => !isDone(a.state));
		if (!hasRunning) return;
		timerHandle = setTimer(() => {
			timerHandle = undefined;
			if (disposed) return;
			opts.tui?.requestRender?.();
			armRefresh();
		}, 250);
	};

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		if (timerHandle !== undefined) {
			clearTimer(timerHandle);
			timerHandle = undefined;
		}
	};

	const finish = (res: AgentListResult): void => {
		dispose();
		opts.done(res);
	};

	const activateIndex = (idx: number): void => {
		const list = entries();
		const item = list[idx];
		if (!item || item.kind === "lead") finish({ kind: "close" });
		else finish({ kind: "select", agentId: item.agent.id });
	};

	armRefresh();

	return {
		render(width: number): string[] {
			const w = Math.max(1, width);
			const now = nowFn();
			const frame = Math.floor(now / 200);
			const list = entries();
			clampSelection(list);
			const lines: string[] = [];
			for (let i = 0; i < list.length; i++) {
				const item = list[i]!;
				const isSelected = i === selectedIndex;
				const marker = isSelected ? fg("accent", "▶ ") : "  ";
				if (item.kind === "lead") {
					const label = isSelected ? bold(fg("accent", "리드")) : fg("text", "리드");
					lines.push(opts.truncateToWidth(`${marker}${label} ${fg("dim", "(main session)")}`, w));
				} else {
					const row = formatAgentRowLabel(item.agent, fg, frame, now);
					const styled = isSelected ? bold(fg("accent", row)) : row;
					lines.push(opts.truncateToWidth(`${marker}${styled}`, w));
				}
			}
			lines.push(opts.truncateToWidth(fg("dim", "  ↑/↓ 이동 · Enter 열기 · Esc 닫기"), w));
			return lines;
		},

		handleInput(data: string): void {
			const list = entries();
			clampSelection(list);
			const matchOpts = { matchesKey: opts.matchesKey, keybindings: opts.keybindings };
			if (matchNavKey(data, "escape", matchOpts, ["tui.select.cancel"])) {
				finish({ kind: "close" });
				return;
			}
			if (matchNavKey(data, "up", matchOpts, ["tui.select.up", "tui.editor.cursorUp"])) {
				if (selectedIndex === 0) {
					finish({ kind: "close" });
					return;
				}
				selectedIndex = Math.max(0, selectedIndex - 1);
				opts.tui?.requestRender?.();
				return;
			}
			if (matchNavKey(data, "down", matchOpts, ["tui.select.down", "tui.editor.cursorDown"])) {
				selectedIndex = Math.min(list.length - 1, selectedIndex + 1);
				opts.tui?.requestRender?.();
				return;
			}
			if (matchNavKey(data, "enter", matchOpts, ["tui.select.confirm"])) {
				activateIndex(selectedIndex);
			}
		},

		handleMouse(event: NavMouseEvent) {
			const list = entries();
			if (list.length === 0) return undefined;
			if (event.type === "wheel" && event.wheelDelta) {
				const delta = event.wheelDelta < 0 ? -1 : 1;
				selectedIndex = Math.max(0, Math.min(list.length - 1, selectedIndex + delta));
				opts.tui?.requestRender?.();
				return { handled: true, render: true };
			}
			if (event.button !== "left" || (event.type !== "press" && event.type !== "click")) return undefined;
			if (event.y < 0 || event.y >= list.length) return undefined;
			selectedIndex = event.y;
			if (event.type === "click") activateIndex(selectedIndex);
			else opts.tui?.requestRender?.();
			return { handled: true, render: true };
		},

		invalidate(): void {},
		dispose,
	};
}

export interface FullScreenAgentViewOptions {
	initialAgentId: string;
	getAgents: () => NavigableAgent[];
	getAgentById: (id: string) => NavigableAgent | undefined;
	loadTranscript: (id: string, state: ChildState | undefined) => SessionViewLoadResult;
	/** pi's chat components and the lead's render settings: when given, the record area is drawn with them instead of `loadTranscript`. */
	native?: NativeViewOptions;
	tui: { requestRender?: () => void; terminal?: { rows?: number } } | undefined;
	theme: { fg?: (c: string, s: string) => string; bold?: (s: string) => string } | undefined;
	keybindings: { matches?: (d: string, id: string) => boolean } | undefined;
	done: () => void;
	truncateToWidth: (text: string, width: number) => string;
	visibleWidth?: WidthMeasurer;
	matchesKey?: KeyMatcher;
	now?: () => number;
	setTimer?: (fn: () => void, ms: number) => unknown;
	clearTimer?: (h: unknown) => void;
}

interface BarHitbox {
	kind: "lead" | "agent";
	agentId?: string;
	lineOffset: number;
	startCol: number;
	endCol: number;
}

/**
 * Full-screen overlay showing one agent at a time:
 * - Row 0: Header (role · id · model · status · elapsed)
 * - Middle: Live transcript (auto-following tail, ↑/↓/PgUp/PgDn/wheel scrollable)
 * - Bottom: Wrapped agent bar (`리드` + all agents, current highlighted, ←/→/Tab/Shift+Tab/click switch)
 */
export function createFullScreenAgentView(opts: FullScreenAgentViewOptions): NavComponent {
	const fg: Fg = typeof opts.theme?.fg === "function" ? opts.theme.fg.bind(opts.theme) : (_c, s) => s;
	const bold = typeof opts.theme?.bold === "function" ? opts.theme.bold.bind(opts.theme) : (s: string) => s;
	const measureWidth: WidthMeasurer = opts.visibleWidth ?? fallbackVisibleWidth;
	const nowFn = opts.now ?? (() => Date.now());
	const setTimer =
		opts.setTimer ??
		((fn: () => void, ms: number) => {
			const h = setTimeout(fn, ms);
			(h as { unref?: () => void }).unref?.();
			return h;
		});
	const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));

	let activeAgentId = opts.initialAgentId;
	const pinnedAgentIds: string[] = [opts.initialAgentId];
	let followTail = true;
	let scrollOffset = 0;
	let disposed = false;
	let timerHandle: unknown;
	let barHitboxes: BarHitbox[] = [];
	let lastBarStartRow = 0;
	let lastBarLineCount = 1;

	const collectBarAgents = (): NavigableAgent[] => {
		const liveList = opts.getAgents();
		const byId = new Map<string, NavigableAgent>();
		const ordered: NavigableAgent[] = [];
		for (const a of liveList) {
			if (!pinnedAgentIds.includes(a.id)) pinnedAgentIds.push(a.id);
			if (!byId.has(a.id)) {
				byId.set(a.id, a);
				ordered.push(a);
			}
		}
		// Keep agents that finished while the full-screen view remained open on the bar with their result icon.
		for (const pid of pinnedAgentIds) {
			if (byId.has(pid)) continue;
			const agent = opts.getAgentById(pid);
			if (agent) {
				byId.set(pid, agent);
				ordered.push(agent);
			}
		}
		return ordered;
	};

	let viewState: SessionViewLoadResult = { status: "ok", lines: [] };
	let lastObservedStatus: ChildState["status"] | undefined;
	let lastObservedStateRef: ChildState | undefined;
	let lastWidth = 80;
	// One record per agent, kept while the view is open: switching back to an agent reuses its components.
	const nativeRecords = new Map<string, NativeRecord>();
	const nativeRecordFor = (id: string): NativeRecord | undefined => {
		const native = opts.native;
		if (!native) return undefined;
		let record = nativeRecords.get(id);
		if (!record) {
			record = createNativeRecord(native, { sessionFile: () => native.sessionFile(id), dim: (text) => fg("dim", text) });
			nativeRecords.set(id, record);
		}
		return record;
	};

	const reloadTranscript = (): void => {
		if (disposed) return;
		const agent = opts.getAgentById(activeAgentId);
		const record = nativeRecordFor(activeAgentId);
		if (record) record.refresh(agent?.state);
		else viewState = opts.loadTranscript(activeAgentId, agent?.state);
		lastObservedStatus = agent?.state.status;
		lastObservedStateRef = agent?.state;
	};
	reloadTranscript();

	const termRows = (): number => {
		const r = opts.tui?.terminal?.rows;
		return typeof r === "number" && r > 0 ? r : 24;
	};

	// Header (line 0) + rule (line 1) + bottom rule (line rows-barLines-1) + barLines = 3 + barLines
	const viewportHeight = (): number => Math.max(1, termRows() - 3 - lastBarLineCount);

	const transcriptBodyLines = (width: number): string[] => {
		const record = nativeRecordFor(activeAgentId);
		if (record) {
			const lines = record.lines(width);
			return lines.length === 0 ? ["(아직 표시할 항목이 없습니다)"] : lines;
		}
		if (viewState.status === "missing") return [MSG_NO_SESSION];
		if (viewState.status === "error") return viewState.lines;
		if (viewState.lines.length === 0) return ["(아직 표시할 항목이 없습니다)"];
		return viewState.lines;
	};

	const armRefresh = (): void => {
		if (disposed || timerHandle !== undefined) return;
		timerHandle = setTimer(() => {
			timerHandle = undefined;
			if (disposed) return;
			const barAgents = collectBarAgents();
			const curAgent = barAgents.find((a) => a.id === activeAgentId) ?? opts.getAgentById(activeAgentId);
			const curState = curAgent?.state;
			const curRunning = Boolean(curState && !isDone(curState));
			const anyRunning = barAgents.some((a) => !isDone(a.state));
			const stateChanged = curState !== lastObservedStateRef || curState?.status !== lastObservedStatus;
			if (curRunning || stateChanged) {
				reloadTranscript();
				opts.tui?.requestRender?.();
			} else if (anyRunning) {
				opts.tui?.requestRender?.();
			}
			armRefresh();
		}, SESSION_REFRESH_MS);
	};

	const dispose = (): void => {
		if (disposed) return;
		disposed = true;
		if (timerHandle !== undefined) {
			clearTimer(timerHandle);
			timerHandle = undefined;
		}
	};

	const closeToLead = (): void => {
		dispose();
		opts.done();
	};

	const switchToAgent = (nextId: string): void => {
		if (nextId === activeAgentId) return;
		activeAgentId = nextId;
		followTail = true;
		scrollOffset = 0;
		reloadTranscript();
		armRefresh();
		opts.tui?.requestRender?.();
	};

	armRefresh();

	return {
		render(width: number): string[] {
			const w = Math.max(1, width);
			lastWidth = w;
			const rows = termRows();
			const now = nowFn();
			const frame = Math.floor(now / 200);
			const barAgents = collectBarAgents();
			const active = barAgents.find((a) => a.id === activeAgentId) ?? opts.getAgentById(activeAgentId);
			const s = active?.state;

			// Header line (line 0) MUST start with / include agent role, id, model, status, elapsed
			const idClean = sanitizeTerminalText(activeAgentId);
			const targetClean = s ? sanitizeTerminalText(s.target) : "agent";
			const modelStr = s?.model ? `${sanitizeTerminalText(s.model)}${s.thinking ? `:${sanitizeTerminalText(s.thinking)}` : ""}` : "";
			const statusStr = s ? (isDone(s) ? s.status : `${s.status}`) : "unknown";
			const elapsedStr = s ? elapsed(s, now) : "";
			const rateStr = s ? tps(s.usage) : undefined;
			const headerParts = [
				bold(fg("accent", idClean)),
				fg("text", targetClean),
				...(modelStr ? [fg("muted", modelStr)] : []),
				...(active?.isReviewer && active.round !== undefined && active.maxRounds !== undefined ? [fg("accent", `r${active.round}/${active.maxRounds}`)] : []),
				fg(s && isDone(s) ? (s.status === "completed" ? "success" : "error") : "warning", statusStr),
				...(rateStr ? [fg("muted", rateStr)] : []),
				...(elapsedStr ? [fg("muted", elapsedStr)] : []),
			];
			const headerLine = headerParts.join(fg("muted", " · "));
			const ruleLine = fg("border", "─".repeat(w));

			// Bottom agent bar: `리드` first, then all barAgents, wrapped cleanly to `w` so no chip or active highlight is truncated
			const barChips: Array<{ text: string; kind: "lead" | "agent"; agentId?: string }> = [
				{ text: " 리드 ", kind: "lead" },
				...barAgents.map((a) => {
					const isCur = a.id === activeAgentId;
					const icon = isDone(a.state) ? statusIcon(a.state, fg) : fg("accent", WIDGET_SPINNER[frame % WIDGET_SPINNER.length]);
					const arrow = a.isReviewer ? "↳ " : "";
					const rawChip = `${arrow}${icon} ${sanitizeTerminalText(a.id)}`;
					const text = isCur ? bold(fg("accent", `[${rawChip}]`)) : fg("muted", ` ${rawChip} `);
					return { text, kind: "agent" as const, agentId: a.id };
				}),
			];

			const sep = fg("border", " │ ");
			const sepW = measureWidth(sep);
			const barLines: string[] = [];
			barHitboxes = [];
			let lineChips: string[] = [];
			let lineWidth = 0;

			for (const chip of barChips) {
				const chipW = measureWidth(chip.text);
				if (lineChips.length > 0 && lineWidth + sepW + chipW > w) {
					barLines.push(lineChips.join(sep));
					lineChips = [];
					lineWidth = 0;
				}
				const lineOffset = barLines.length;
				const startCol = lineChips.length > 0 ? lineWidth + sepW : 0;
				const endCol = startCol + chipW;
				barHitboxes.push({ kind: chip.kind, agentId: chip.agentId, lineOffset, startCol, endCol });
				lineChips.push(chip.text);
				lineWidth = endCol;
			}
			if (lineChips.length > 0) {
				const navHint = fg("dim", "  ←/→/Tab 이동 · ↑/↓/PgUp/PgDn 스크롤 · Esc 리드");
				const hintW = measureWidth(navHint);
				const base = lineChips.join(sep);
				barLines.push(lineWidth + hintW <= w ? `${base}${navHint}` : base);
			} else {
				barLines.push("");
			}

			// Cap barLines only if terminal rows is impossibly tiny (<5)
			const maxBarLines = Math.max(1, rows - 4);
			const visibleBarLines = barLines.slice(0, maxBarLines);
			lastBarLineCount = visibleBarLines.length;
			lastBarStartRow = Math.max(0, rows - lastBarLineCount);

			const vh = Math.max(1, rows - 3 - lastBarLineCount);
			const body = transcriptBodyLines(w);
			const maxS = Math.max(0, body.length - vh);
			if (followTail) scrollOffset = maxS;
			else scrollOffset = Math.max(0, Math.min(scrollOffset, maxS));
			const visibleBody = body.slice(scrollOffset, scrollOffset + vh);
			while (visibleBody.length < vh) visibleBody.push("");

			const allLines = [headerLine, ruleLine, ...visibleBody, ruleLine, ...visibleBarLines];
			return allLines.slice(0, rows).map((l) => opts.truncateToWidth(l, w));
		},

		handleInput(data: string): void {
			const matchOpts = { matchesKey: opts.matchesKey, keybindings: opts.keybindings };
			if (matchNavKey(data, "escape", matchOpts, ["tui.select.cancel"])) {
				closeToLead();
				return;
			}

			const barAgents = collectBarAgents();
			const barSlots: Array<{ kind: "lead" } | { kind: "agent"; id: string }> = [
				{ kind: "lead" },
				...barAgents.map((a) => ({ kind: "agent" as const, id: a.id })),
			];
			const curIdx = Math.max(0, barSlots.findIndex((x) => x.kind === "agent" && x.id === activeAgentId));

			if (matchNavKey(data, "left", matchOpts) || matchNavKey(data, "shift+tab", matchOpts)) {
				const nextIdx = curIdx - 1;
				if (nextIdx <= 0) {
					closeToLead();
					return;
				}
				const target = barSlots[nextIdx];
				if (target?.kind === "agent") switchToAgent(target.id);
				return;
			}
			if (matchNavKey(data, "right", matchOpts)) {
				const nextIdx = Math.min(barSlots.length - 1, curIdx + 1);
				const target = barSlots[nextIdx];
				if (target?.kind === "agent") switchToAgent(target.id);
				return;
			}
			if (matchNavKey(data, "tab", matchOpts)) {
				const nextIdx = (curIdx + 1) % barSlots.length;
				const target = barSlots[nextIdx];
				if (!target || target.kind === "lead") {
					closeToLead();
					return;
				}
				switchToAgent(target.id);
				return;
			}

			const vh = viewportHeight();
			const body = transcriptBodyLines(lastWidth);
			const maxS = Math.max(0, body.length - vh);
			if (followTail) scrollOffset = maxS;
			const pageStep = Math.max(1, vh - 2);

			if (matchNavKey(data, "up", matchOpts, ["tui.select.up", "tui.editor.cursorUp"])) {
				followTail = false;
				scrollOffset = Math.max(0, scrollOffset - 1);
				opts.tui?.requestRender?.();
			} else if (matchNavKey(data, "down", matchOpts, ["tui.select.down", "tui.editor.cursorDown"])) {
				scrollOffset = Math.min(maxS, scrollOffset + 1);
				if (scrollOffset >= maxS) followTail = true;
				opts.tui?.requestRender?.();
			} else if (matchNavKey(data, "pageUp", matchOpts, ["tui.select.pageUp", "tui.editor.pageUp"])) {
				followTail = false;
				scrollOffset = Math.max(0, scrollOffset - pageStep);
				opts.tui?.requestRender?.();
			} else if (matchNavKey(data, "pageDown", matchOpts, ["tui.select.pageDown", "tui.editor.pageDown"])) {
				scrollOffset = Math.min(maxS, scrollOffset + pageStep);
				if (scrollOffset >= maxS) followTail = true;
				opts.tui?.requestRender?.();
			}
		},

		handleMouse(event: NavMouseEvent) {
			const vh = viewportHeight();
			const body = transcriptBodyLines(lastWidth);
			const maxS = Math.max(0, body.length - vh);
			if (event.type === "wheel" && event.wheelDelta) {
				if (followTail) scrollOffset = maxS;
				const step = event.wheelDelta < 0 ? -3 : 3;
				scrollOffset = Math.max(0, Math.min(maxS, scrollOffset + step));
				followTail = scrollOffset >= maxS;
				opts.tui?.requestRender?.();
				return { handled: true, render: true };
			}
			if (event.button === "left" && event.type === "click" && event.y >= lastBarStartRow && event.y < lastBarStartRow + lastBarLineCount) {
				const lineOffset = event.y - lastBarStartRow;
				const hit = barHitboxes.find((b) => b.lineOffset === lineOffset && event.x >= b.startCol && event.x < b.endCol);
				if (!hit) return undefined;
				if (hit.kind === "lead") {
					closeToLead();
					return { handled: true };
				}
				if (hit.agentId) {
					switchToAgent(hit.agentId);
					return { handled: true, render: true };
				}
			}
			return undefined;
		},

		invalidate(): void {},
		dispose,
	};
}
