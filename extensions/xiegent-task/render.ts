/**
 * Pure formatting/rendering helpers for child state, split out of index.ts so tests can import them
 * directly. Nothing here imports @earendil-works/* runtime packages: expandedChild receives the
 * pi-tui component constructors (and the markdown theme lookup) as parameters from index.ts.
 *
 * formatToolCall() is adapted from pi's examples/extensions/subagent (MIT).
 */
import * as os from "node:os";
import { isDone } from "./child-run.ts";
import type { ChildState, ToolTiming, Usage } from "./child-run.ts";

export type Fg = (color: any, text: string) => string;

/** Tool calls/texts shown per child in the collapsed rendering. */
export const COLLAPSED_ITEMS = 5;

export function shortenPath(p: string, home: string = os.homedir()): string {
	return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

export function formatToolCall(name: string, args: Record<string, unknown>, fg: Fg, home?: string): string {
	const str = (v: unknown, d = "...") => (typeof v === "string" && v ? v : d);
	switch (name) {
		case "bash": {
			const c = str(args.command);
			return fg("muted", "$ ") + fg("toolOutput", c.length > 70 ? `${c.slice(0, 70)}...` : c);
		}
		case "read": {
			let t = fg("accent", shortenPath(str(args.path ?? args.file_path), home));
			const off = args.offset as number | undefined;
			const lim = args.limit as number | undefined;
			if (off !== undefined || lim !== undefined) {
				const s = off ?? 1;
				t += fg("warning", `:${s}${lim !== undefined ? `-${s + lim - 1}` : ""}`);
			}
			return fg("muted", "read ") + t;
		}
		case "write":
		case "edit":
			return fg("muted", `${name} `) + fg("accent", shortenPath(str(args.path ?? args.file_path), home));
		case "ls":
			return fg("muted", "ls ") + fg("accent", shortenPath(str(args.path, "."), home));
		case "find":
			return fg("muted", "find ") + fg("accent", str(args.pattern, "*")) + fg("dim", ` in ${shortenPath(str(args.path, "."), home)}`);
		case "grep":
			return fg("muted", "grep ") + fg("accent", `/${str(args.pattern, "")}/`) + fg("dim", ` in ${shortenPath(str(args.path, "."), home)}`);
		default: {
			const a = JSON.stringify(args);
			return fg("accent", name) + fg("dim", ` ${a.length > 60 ? `${a.slice(0, 60)}...` : a}`);
		}
	}
}

export function fmtTokens(n: number): string {
	if (n < 1000) return String(n);
	if (n < 1_000_000) return `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k`;
	return `${(n / 1_000_000).toFixed(1)}M`;
}

export function elapsed(s: ChildState, now = Date.now()): string {
	if (!s.startedAt) return "";
	const sec = Math.round(((s.endedAt ?? now) - s.startedAt) / 1000);
	return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}

/** Output tokens (thinking included) per second of model time (see Usage.genMs). */
export function tps(u: Usage): string | undefined {
	if (!u.output || !u.genMs) return undefined;
	const v = u.output / (u.genMs / 1000);
	return `${v < 10 ? v.toFixed(1) : Math.round(v)} tok/s`;
}

/** "idle 3m" when a running child has produced no event for a minute or more, else "". */
export const IDLE_AFTER_MS = 60_000;
export function idleFor(s: ChildState, now = Date.now()): string {
	if (s.status !== "running" || !s.lastEventAt) return "";
	const ms = now - s.lastEventAt;
	return ms >= IDLE_AFTER_MS ? `idle ${Math.floor(ms / 60_000)}m` : "";
}

/** "4m10s" / "51s" / "820ms": compact duration for the timing line. */
export function fmtDuration(ms: number): string {
	const v = Math.max(0, Math.round(ms));
	if (v < 1000) return `${v}ms`;
	const sec = Math.round(v / 1000);
	if (sec < 60) return `${sec}s`;
	const min = Math.floor(sec / 60);
	return sec % 60 ? `${min}m${String(sec % 60).padStart(2, "0")}s` : `${min}m`;
}

/** Per-tool wall time for the whole run, slowest-total first: `bash 32x 4m10s, edit 12x 3s`. */
export function toolTimeLine(t: ToolTiming | undefined): string | undefined {
	const rows = Object.entries(t?.byTool ?? {}).sort((a, b) => b[1].totalMs - a[1].totalMs);
	if (rows.length === 0) return undefined;
	return rows.map(([name, v]) => `${name} ${v.count}x ${fmtDuration(v.totalMs)}`).join(", ");
}

/** The slowest individual tool calls of the run: `bash "npm test" 51s, edit src/a.ts 3s`. */
export function slowestToolLine(t: ToolTiming | undefined): string | undefined {
	const calls = t?.slowest ?? [];
	if (calls.length === 0) return undefined;
	return calls.map((c) => `${c.name} ${JSON.stringify(c.arg)} ${fmtDuration(c.ms)}`).join(", ");
}

/**
 * The one-line timing summary of a finished run: `tools: …; slowest: …` plus the model time already
 * in usage.genMs. Undefined when the run recorded no tool call and no model time.
 */
export function timingLines(s: ChildState): string | undefined {
	const parts: string[] = [];
	const tools = toolTimeLine(s.toolTiming);
	const slowest = slowestToolLine(s.toolTiming);
	if (tools) parts.push(`tools: ${tools}${slowest ? `; slowest: ${slowest}` : ""}`);
	if (s.usage.genMs) parts.push(`model ${fmtDuration(s.usage.genMs)}`);
	return parts.length > 0 ? parts.join("; ") : undefined;
}

export function usageLine(s: ChildState): string {
	const u = s.usage;
	const parts: string[] = [];
	if (u.turns) parts.push(`${u.turns} turn${u.turns > 1 ? "s" : ""}`);
	if (u.toolCalls) parts.push(`${u.toolCalls} tools`);
	if (u.input) parts.push(`↑${fmtTokens(u.input)}`);
	if (u.output) parts.push(`↓${fmtTokens(u.output)}`);
	const rate = tps(u);
	if (rate) parts.push(rate);
	if (u.dups) parts.push(`dup ${u.dups}`);
	if (u.verify) parts.push(`jev:${u.verify}`);
	if (s.route) parts.push(`route:${s.route}`);
	if (s.memVersion) parts.push(`mem:${s.memVersion}`);
	if (u.cacheRead) parts.push(`R${fmtTokens(u.cacheRead)}`);
	if (u.cost) parts.push(`$${u.cost.toFixed(4)}`);
	const e = elapsed(s);
	if (e) parts.push(e);
	if (s.model) parts.push(s.model);
	return parts.join(" · ");
}

export function statusIcon(s: ChildState, fg: Fg): string {
	switch (s.status) {
		case "queued":
			return fg("muted", "○");
		case "running":
			return fg("warning", "⏳");
		case "completed":
			return fg("success", "✓");
		case "cancelled":
			return fg("muted", "⊘");
		default:
			return fg("error", "✗");
	}
}

export const targetName = (t: string) => t.replace(/^(agent|category):/, "");

export function childHeader(s: ChildState, fg: Fg, bold: (t: string) => string): string {
	let h = `${statusIcon(s, fg)} ${fg("toolTitle", bold(targetName(s.target)))} ${fg("dim", s.label)}`;
	if (s.id) h += fg("muted", ` [${s.id}]`);
	if (s.status === "error" && s.error) h += `\n  ${fg("error", s.error.split("\n")[0].slice(0, 200))}`;
	return h;
}

export function collapsedChild(s: ChildState, fg: Fg, bold: (t: string) => string, limit = COLLAPSED_ITEMS): string {
	let t = childHeader(s, fg, bold);
	const tools = s.items.filter((i) => i.type === "tool");
	const shown = tools.slice(-limit);
	if (tools.length > shown.length) t += `\n  ${fg("muted", `… ${tools.length - shown.length} earlier tool calls`)}`;
	for (const i of shown) if (i.type === "tool") t += `\n  ${fg("muted", "→ ")}${formatToolCall(i.name, i.args, fg)}`;
	if (isDone(s) && s.output && s.status === "completed") {
		const p = previewOf(s.output);
		t += `\n  ${fg("toolOutput", p.text)}${p.more ? fg("muted", " …") : ""}`;
	} else if (s.status === "queued") {
		t += `\n  ${fg("muted", "(queued)")}`;
	} else if (s.status === "running" && tools.length === 0) {
		t += `\n  ${fg("muted", "(starting…)")}`;
	}
	const u = usageLine(s);
	if (u) t += `\n  ${fg("dim", u)}`;
	return t;
}

/** One-line preview of a result: prefer an <answer> block, skip lines that are only tags or headings. */
export function previewOf(output: string, max = 160): { text: string; more: boolean } {
	const answer = output.match(/<answer>([\s\S]*?)<\/answer>/)?.[1] ?? output;
	const lines = answer
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !/^<\/?[\w-]+>$/.test(l) && !/^#+\s*$/.test(l));
	const joined = lines.join(" ").replace(/\s+/g, " ");
	return { text: joined.slice(0, max), more: joined.length > max };
}

/** pi-tui component constructors expandedChild needs, passed in so this module stays pi-free. */
export interface ExpandedChildDeps {
	Container: new (...args: any[]) => any;
	Text: new (...args: any[]) => any;
	Spacer: new (...args: any[]) => any;
	Markdown: new (...args: any[]) => any;
	getMarkdownTheme: () => any;
}

export function expandedChild(s: ChildState, theme: any, deps: ExpandedChildDeps) {
	const { Container, Markdown, Spacer, Text, getMarkdownTheme } = deps;
	const fg: Fg = theme.fg.bind(theme);
	const c = new Container();
	c.addChild(new Text(childHeader(s, fg, theme.bold.bind(theme)), 0, 0));
	c.addChild(new Text(fg("muted", "─── Prompt ───"), 0, 0));
	c.addChild(new Text(fg("dim", s.prompt), 0, 0));
	c.addChild(new Spacer(1));
	c.addChild(new Text(fg("muted", "─── Trace ───"), 0, 0));
	for (const i of s.items) {
		if (i.type === "tool") c.addChild(new Text(`${fg("muted", "→ ")}${formatToolCall(i.name, i.args, fg)}`, 0, 0));
	}
	if (s.output && isDone(s)) {
		c.addChild(new Spacer(1));
		c.addChild(new Text(fg("muted", "─── Result ───"), 0, 0));
		c.addChild(new Markdown(s.output.trim(), 0, 0, getMarkdownTheme()));
	}
	const u = usageLine(s);
	if (u) {
		c.addChild(new Spacer(1));
		c.addChild(new Text(fg("dim", u), 0, 0));
	}
	return c;
}
