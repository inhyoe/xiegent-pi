/**
 * The /mapping command and its terminal screen (docs/specs/2026-12-14-mapping-design.md). Plain text only (no color needed), widths are
 * counted in terminal columns (Hangul and CJK take two), every line is cut to the width it is given. Korean keeps its familiar bilingual hints; English uses English-only labels.
 * Keys: list ↑↓ Enter Esc; edit ↑↓ Space(add/remove) u/d(order) 1-9(regular weight) r(regular/backup) l(link stages) Tab(stage) Enter Esc.
 * Nothing is saved before the scope step and the final Enter; only keys typed in this screen can save.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";
import { getUiLanguage, startUiSession, uiAgentDir, type UiLanguage } from "../shared/ui-language.ts";
import { mappingLabels, type MappingLabels } from "./mapping-labels.ts";

import { allowedModels, hasPlacement, placementOf, plain, type Mapping, type MappingState, type Placement, type RoleView, type SaveResult, type Stage, type StageView } from "./role-mapping.ts";

const wide = (cp: number): boolean =>
	(cp >= 0x1100 && cp <= 0x115f) || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe6f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6);
export const cols = (s: string): number => {
	let n = 0;
	for (const ch of s) n += wide(ch.codePointAt(0) ?? 0) ? 2 : 1;
	return n;
};
/** `s` cut to at most `w` columns, with an ellipsis when something was dropped. */
export const fit = (s: string, w: number): string => {
	if (cols(s) <= w) return s;
	let out = "";
	let n = 0;
	for (const ch of s) {
		const c = cols(ch);
		if (n + c > w - 1) break;
		out += ch;
		n += c;
	}
	return w > 0 ? `${out}…` : "";
};
const pad = (s: string, w: number): string => {
	const f = fit(s, w);
	return f + " ".repeat(Math.max(0, w - cols(f)));
};
const wrap = (s: string, w: number): string[] => {
	const out: string[] = [];
	let cur = "";
	for (const ch of s) {
		if (cols(cur) + cols(ch) > w) {
			out.push(cur);
			cur = "";
		}
		cur += ch;
	}
	if (cur || out.length === 0) out.push(cur);
	return out;
};

const RAW: Record<string, string[]> = { up: ["\x1b[A", "\x1bOA"], down: ["\x1b[B", "\x1bOB"], enter: ["\r", "\n"], escape: ["\x1b"], tab: ["\t"], space: [" "] };

type Screen = "list" | "edit" | "scope" | "confirm" | "discard";
type Action = "session" | "pc" | "release" | "restore";
interface Draft {
	role: string;
	p: Placement;
	base: Placement;
	linked: boolean;
	stage: Stage;
}
export interface ScreenIO {
	rows(): number;
	done(): void;
	/** pi-tui's matchesKey when available (kitty and modifier aware); raw escape sequences otherwise. */
	matches?: (data: string, key: string) => boolean;
	requestRender?: () => void;
}

/** The verifier has no fixed regular or backup model: its router picks among the candidates by the task's conditions, so every view lists them as such. */
const VERIFIER = "verifier";
const stageText = (s: StageView, role: string, copy: MappingLabels): string => {
	if (role === VERIFIER) return `${copy.candidate}: ${[...s.regular, ...s.fallback].map((r) => r.label).join(" · ") || "—"}`;
	const names = s.regular.map((r) => r.label).join(" · ") || "—";
	const ratio = s.regular.length > 1 ? ` ${s.regular.map((r) => r.weight).join(":")}` : "";
	return `${names}${ratio}${s.fallback.length ? ` + ${copy.backup} ${s.fallback.map((f) => f.label).join(" · ")}` : ""}`;
};
const viewText = (v: RoleView, copy: MappingLabels): string =>
	v.differs ? `${copy.normal} ${stageText(v.other, v.role, copy)} / ${copy.hard} ${stageText(v.hard, v.role, copy)}` : `${copy.normalHard} ${stageText(v.other, v.role, copy)}`;
const windowStart = (total: number, cursor: number, size: number): number => Math.min(Math.max(0, cursor - Math.floor(size / 2)), Math.max(0, total - size));

export class MappingScreen {
	private screen: Screen = "list";
	private cursor = 0;
	private row = 0;
	private option = 0;
	private pending: Action | undefined;
	private message = "";
	private readonly drafts = new Map<string, Draft>();
	private editing: string | undefined;
	/** The width of the last render: a save confirmation checks what that screen shows. */
	private width = 80;

	private readonly mapping: Mapping;
	private state: MappingState;
	private readonly io: ScreenIO;
	private readonly copy: MappingLabels;

	constructor(mapping: Mapping, state: MappingState, io: ScreenIO, startRole?: string, language: UiLanguage = getUiLanguage()) {
		this.copy = mappingLabels[language];
		this.mapping = mapping;
		this.state = state;
		this.io = io;
		if (state.changedElsewhere) this.message = this.copy.reloaded;
		if (startRole) this.startEdit(startRole);
	}

	private roleName(role: string): string {
		return this.copy[`role.${role}` as Extract<keyof MappingLabels, `role.${string}`>] ?? plain(role);
	}
	private problem(code: string): string {
		return this.copy[`problem.${code}` as Extract<keyof MappingLabels, `problem.${string}`>] ?? code;
	}
	private is(data: string, key: string): boolean {
		if (this.io.matches) return this.io.matches(data, key);
		return RAW[key] ? RAW[key].includes(data) : data === key;
	}
	private view(role: string): RoleView | undefined {
		return this.state.rows.find((r) => r.role === role);
	}
	private get draft(): Draft | undefined {
		return this.editing ? this.drafts.get(this.editing) : undefined;
	}
	private dirty(d: Draft): boolean {
		return !isDeepStrictEqual(d.p, d.base);
	}

	private startEdit(role: string): void {
		const v = this.view(role);
		if (!v) return;
		if (this.state.inactive) {
			this.message = this.copy[`inactive.${this.state.inactive}`] ?? this.copy["inactive.table"];
			return;
		}
		if (!v.editable) {
			this.message = this.copy["error.task-config"];
			return;
		}
		if (!this.drafts.has(role)) {
			const base = placementOf(this.state.table, role);
			if (!base) return;
			this.drafts.set(role, { role, base, p: structuredClone(base), linked: isDeepStrictEqual(base.hard, base.other), stage: "other" });
		}
		this.editing = role;
		this.row = 0;
		this.screen = "edit";
		this.message = "";
	}

	private items(d: Draft): { id: string; inList: boolean }[] {
		const list = d.linked ? d.p.other : d.p[d.stage];
		return [...list.map((id) => ({ id, inList: true })), ...allowedModels(this.state.base, d.role).filter((id) => !list.includes(id)).map((id) => ({ id, inList: false }))];
	}
	private label(id: string): string {
		const rows = this.state.rows;
		for (const r of rows) for (const n of [...r.hard.regular, ...r.hard.fallback, ...r.other.regular, ...r.other.fallback]) if (n.id === id) return n.label;
		const m = (this.state.base.models as Record<string, { label?: unknown } | undefined> | undefined)?.[id];
		return typeof m?.label === "string" ? m.label.replace(/[\u0000-\u001f\u007f-\u009f]/g, "").slice(0, 24) : id.replace(/[^\w.-]/g, "").slice(0, 24);
	}
	private lists(d: Draft): string[][] {
		return d.linked ? [d.p.hard, d.p.other] : [d.p[d.stage]];
	}
	private normalize(d: Draft): void {
		const at = (id: string): number => (d.p.other.includes(id) ? d.p.other.indexOf(id) : 99);
		d.p.rotation.sort((a, b) => at(a[0]) - at(b[0]));
	}

	private edit(data: string): void {
		const d = this.draft;
		if (!d) return;
		const items = this.items(d);
		const it = items[this.row];
		const num = "123456789".split("").find((k) => this.is(data, k));
		if (this.is(data, "escape")) {
			this.screen = "list";
			this.message = "";
		} else if (this.is(data, "up")) this.row = Math.max(0, this.row - 1);
		else if (this.is(data, "down")) this.row = Math.min(items.length - 1, this.row + 1);
		else if (this.is(data, "tab")) {
			if (d.linked) this.message = this.copy.linked;
			else d.stage = d.stage === "other" ? "hard" : "other";
			this.row = 0;
		} else if (this.is(data, "l")) {
			if (d.linked) d.linked = false;
			else {
				d.linked = true;
				if (d.stage === "hard") d.p.other = [...d.p.hard];
				else d.p.hard = [...d.p.other];
			}
			this.row = 0;
		} else if (this.is(data, "enter")) {
			// An invalid draft cannot be saved, but release and restore need no draft: go on when one of them is offered.
			const problem = this.mapping.check(this.state, d.role, d.p);
			const first = this.options(d).findIndex((o) => o.enabled);
			if (problem && first < 0) this.message = this.problem(problem);
			else {
				this.screen = "scope";
				this.option = problem ? first : 0;
				this.message = problem ? (this.problem(problem)) : "";
			}
		} else if (!it) return;
		else if (this.is(data, "space") || this.is(data, "a")) {
			const inRotation = d.p.rotation.some(([id]) => id === it.id);
			if (it.inList && !d.linked && inRotation) this.message = this.copy["problem.rotation-not-in-both"];
			else {
				for (const list of this.lists(d)) {
					if (it.inList) list.splice(list.indexOf(it.id), 1);
					else list.push(it.id);
				}
				if (it.inList) d.p.rotation = d.p.rotation.filter(([id]) => id !== it.id);
				this.normalize(d);
				this.row = Math.min(this.row, this.items(d).length - 1);
				this.message = "";
			}
		} else if (this.is(data, "u") || this.is(data, "d")) {
			const up = this.is(data, "u");
			const shown = d.linked ? d.p.other : d.p[d.stage];
			const at = shown.indexOf(it.id);
			const moves = at >= 0 && (up ? at > 0 : at < shown.length - 1);
			for (const list of this.lists(d)) {
				const i = list.indexOf(it.id);
				const j = up ? i - 1 : i + 1;
				if (i >= 0 && j >= 0 && j < list.length) [list[i], list[j]] = [list[j], list[i]];
			}
			if (moves) this.row += up ? -1 : 1;
			this.normalize(d);
		} else if (num !== undefined || this.is(data, "r")) {
			if (d.role === "verifier") {
				this.message = this.copy["problem.no-rotation"];
				return;
			}
			if (d.linked && !it.inList) for (const list of this.lists(d)) list.push(it.id);
			if (!d.p.hard.includes(it.id) || !d.p.other.includes(it.id)) {
				this.message = this.copy["problem.rotation-not-in-both"];
				return;
			}
			const cur = d.p.rotation.find(([id]) => id === it.id);
			if (num !== undefined) {
				if (cur) cur[1] = Number(num);
				else d.p.rotation.push([it.id, Number(num)]);
			} else if (cur) d.p.rotation = d.p.rotation.filter(([id]) => id !== it.id);
			else d.p.rotation.push([it.id, 1]);
			this.message = "";
		}
	}

	private options(d: Draft): { key: Action; text: string; note: string; enabled: boolean }[] {
		const v = this.view(d.role);
		const valid = !this.mapping.check(this.state, d.role, d.p);
		const dirty = valid && this.dirty(d);
		const pcDirty = valid && !isDeepStrictEqual(d.p, placementOf(this.state.base, d.role));
		const out: { key: Action; text: string; note: string; enabled: boolean }[] = [
			{ key: "session", text: this.copy.sessionOnly, note: this.copy.sessionNote, enabled: dirty },
			{ key: "pc", text: this.copy.keepPc, note: this.copy.keepNote, enabled: pcDirty },
		];
		if (v?.source === "session") out.push({ key: "release", text: this.copy.release, note: this.copy.releaseNote, enabled: true });
		if (hasPlacement(this.state.snap?.json ?? {}, d.role) || v?.source === "session") out.push({ key: "restore", text: this.copy.restore, note: this.copy.restoreNote, enabled: true });
		return out;
	}
	private previewFor(d: Draft, action?: Action): RoleView | undefined {
		const p =
			action === "release"
				? placementOf(this.state.base, d.role)
				: action === "restore"
					? this.state.shipped
						? placementOf(this.state.shipped, d.role)
						: undefined
					: d.p;
		return p ? this.mapping.preview(this.state, d.role, p) : undefined;
	}

	private run(d: Draft, action: Action): void {
		const m = this.mapping;
		const res: SaveResult =
			action === "session" ? m.saveSession(this.state, d.role, d.p) : action === "pc" ? m.savePc(this.state, d.role, d.p) : action === "release" ? m.releaseSession(this.state, d.role) : m.restorePc(this.state, d.role);
		this.state = m.open(this.state.sessionId);
		this.pending = undefined;
		if (res.ok) {
			this.message = res.unchanged ? this.copy["ok.none"] : this.copy[`ok.${action}`];
			this.drafts.delete(d.role);
			this.editing = undefined;
			this.screen = "list";
			this.cursor = Math.max(0, this.state.rows.findIndex((r) => r.role === d.role));
		} else {
			this.message = res.problem ? this.problem(res.problem) : (this.copy[`error.${res.error}` as Extract<keyof MappingLabels, `error.${string}`>] ?? this.copy["error.write-failed"]);
			this.screen = "edit";
		}
	}

	handleInput(data: string): void {
		const prev = this.message;
		if (this.screen === "list") {
			const rows = this.state.rows;
			if (this.is(data, "up")) this.cursor = Math.max(0, this.cursor - 1);
			else if (this.is(data, "down")) this.cursor = Math.min(rows.length - 1, this.cursor + 1);
			else if (this.is(data, "enter") && rows[this.cursor]) this.startEdit(rows[this.cursor].role);
			else if (this.is(data, "escape")) {
				if ([...this.drafts.values()].some((d) => this.dirty(d))) this.screen = "discard";
				else this.io.done();
			}
			if (this.message === prev && !this.is(data, "enter")) this.message = "";
		} else if (this.screen === "discard") {
			if (this.is(data, "y")) this.io.done();
			else this.screen = "list";
		} else if (this.screen === "edit") this.edit(data);
		else if (this.draft) {
			const d = this.draft;
			if (this.screen === "scope") {
				const opts = this.options(d);
				if (this.is(data, "up")) this.option = Math.max(0, this.option - 1);
				else if (this.is(data, "down")) this.option = Math.min(opts.length - 1, this.option + 1);
				else if (this.is(data, "escape")) this.screen = "edit";
				else if (this.is(data, "enter")) {
					const o = opts[this.option];
					if (!o?.enabled) {
						const bad = this.mapping.check(this.state, d.role, d.p);
						this.message = bad ? this.problem(bad) : this.copy["ok.none"];
					} else {
						this.pending = o.key;
						this.screen = "confirm";
						this.message = "";
					}
				}
			} else if (this.screen === "confirm") {
				if (this.is(data, "escape")) this.screen = "scope";
				else if (this.is(data, "enter") && this.pending && this.confirm(d, this.width, Math.max(4, this.io.rows())).ok) this.run(d, this.pending);
			}
		}
		this.io.requestRender?.();
	}

	render(width: number): string[] {
		const w = Math.max(1, width);
		this.width = w;
		const rows = Math.max(4, this.io.rows());
		const { head, body, foot } = this.parts(w, rows);
		const avail = Math.max(0, rows - head.length - foot.length);
		const lines = [...head, ...body.slice(0, avail), ...foot];
		return lines.slice(0, rows).map((l) => fit(l, w));
	}

	/** The before and after lines of what `action` would apply; `shown` is false when either side is unavailable. */
	private ba(d: Draft, action?: Action): { lines: string[]; shown: boolean } {
		const before = this.view(d.role);
		const after = this.previewFor(d, action);
		return { lines: [`${this.copy.before}: ${before ? viewText(before, this.copy) : "—"}`, `${this.copy.after}: ${after ? viewText(after, this.copy) : "—"}`], shown: !!before && !!after };
	}
	/** Confirm only when the role, scope, before/after, and effective time are all visible. */
	private confirm(d: Draft, w: number, rows: number): { ok: boolean; note: string; top: string[]; ba: string[]; foot: string[] } {
		const o = this.options(d).find((x) => x.key === this.pending);
		const top = [`${this.copy.role}: ${this.roleName(d.role)} · ${plain(d.role)}`, `${this.copy.scope}: ${o?.text ?? ""}`].flatMap((l) => wrap(l, w));
		const { lines, shown } = this.ba(d, this.pending);
		const ba = lines.flatMap((l) => wrap(l, w));
		const foot = wrap(this.copy.confirmFoot, w);
		return { ok: shown && top.length + ba.length + wrap(this.copy.NEXT, w).length <= rows - 1 - foot.length, note: o?.note ?? "", top, ba, foot };
	}

	private parts(w: number, rows: number): { head: string[]; body: string[]; foot: string[] } {
		const msg = this.message ? wrap(`! ${this.message}`, w) : [];
		const wrapAll = (ls: string[]): string[] => ls.flatMap((l) => wrap(l, w));
		if (this.screen === "list" || this.screen === "discard") {
			const all = this.state.rows;
			const pc = all.filter((r) => r.source === "pc").length;
			const head = [this.copy.overview({ roles: all.length, personal: pc })];
			const wideLayout = w >= 76;
			const foot = this.screen === "discard"
				? wrap(this.copy.discard, w)
				: [...wrap(this.copy.nav, w), ...wrap(this.copy.navHelp, w)];
			const cur = all[this.cursor];
			const detail: string[] = [];
			if (cur) {
				detail.push(`${this.roleName(cur.role)} · ${plain(cur.role)}   ${this.copy[`source.${cur.source}`]}`, viewText(cur, this.copy));
				if (cur.limits.length || cur.taskDependent) detail.push(`${this.copy.limits}: ${[...cur.limits.map((l) => `${l.label} ${this.copy[`limit.${l.kind}`]}`), ...(cur.taskDependent ? [this.copy.perTask] : [])].join(" · ")}`);
				if (!cur.editable) detail.push(this.copy["error.task-config"]);
				if (this.state.inactive) detail.push(this.copy[`inactive.${this.state.inactive}`] ?? this.copy["inactive.table"]);
			}
			const lead = wideLayout ? [pad("", 2) + pad(this.copy.role, 12) + " " + pad(this.copy.ratio, Math.max(8, w - 2 - 12 - 12 - 14 - 3)) + " " + pad(this.copy.backup, 12) + " " + this.copy.scope] : [];
			const room = Math.max(1, rows - head.length - lead.length - foot.length - msg.length - Math.min(detail.length, 3));
			const size = Math.min(all.length, room);
			const start = windowStart(all.length, this.cursor, size);
			const body = all.slice(start, start + size).map((r, i) => {
				const mark = start + i === this.cursor ? "›" : " ";
				const cand = r.role === VERIFIER;
				const models = cand
					? `${this.copy.candidateShort} ${[...r.other.regular, ...r.other.fallback].map((x) => x.label).join(wideLayout ? " · " : "·") || "—"}${r.differs ? "*" : ""}`
					: `${r.other.regular.map((x) => x.label).join(wideLayout ? " · " : "·") || "—"}${r.other.regular.length > 1 ? ` ${r.other.regular.map((x) => x.weight).join(":")}` : ""}${r.differs ? "*" : ""}`;
				if (!wideLayout) return `${mark} ${pad(this.roleName(r.role), 8)} ${models} ${this.copy[`short.${r.source}`]}`;
				const fallback = cand ? "—" : r.other.fallback.map((x) => x.label).join("·") || "—";
				return `${mark} ${pad(this.roleName(r.role), 12)} ${pad(models, Math.max(8, w - 2 - 12 - 12 - 14 - 3))} ${pad(fallback, 12)} ${this.copy[`source.${r.source}`]}`;
			});
			return { head, body: [...lead, ...body, ...wrapAll(detail), ...msg], foot };
		}
		const d = this.draft;
		if (!d) return { head: [], body: [], foot: [] };
		const roleId = plain(d.role);
		const baFor = (action?: Action): string[] => this.ba(d, action).lines;
		if (this.screen === "edit") {
			const items = this.items(d);
			const stageName = d.linked ? this.copy.both : d.stage === "other" ? this.copy.normal : this.copy.hard;
			const head = [`${this.roleName(d.role)} · ${roleId} ${this.copy.edit}   [${stageName}]`];
			const foot = wrap(
				d.role === VERIFIER
					? this.copy.verifierHelp
					: this.copy.stageHelp,
				w,
			);
			const tail = [...wrapAll(baFor()), ...(d.p.rotation.length ? [this.copy.rotation] : []), ...msg];
			const room = Math.max(1, rows - head.length - foot.length - Math.min(tail.length, 4));
			const start = windowStart(items.length, this.row, room);
			const body = items.slice(start, start + room).map((it, i) => {
				const rot = d.p.rotation.find(([id]) => id === it.id);
				const n = d.p[d.linked ? "other" : d.stage].indexOf(it.id) + 1;
				const state = !it.inList ? this.copy.available : d.role === VERIFIER ? this.copy.conditional : rot ? `${this.copy.regular} ×${rot[1]}` : this.copy.backup;
				return `${start + i === this.row ? "›" : " "} ${it.inList ? String(n).padStart(2) : " +"} ${this.label(it.id)}  ${state}`;
			});
			return { head, body: [...body, ...tail], foot };
		}
		if (this.screen === "scope") {
			const opts = this.options(d);
			const badDraft = !!this.mapping.check(this.state, d.role, d.p);
			const head = [`${this.roleName(d.role)} · ${roleId} ${this.copy.saveScope}`];
			const body = [...wrapAll(baFor(opts[this.option]?.key)), ...opts.flatMap((o, i) => [`${i === this.option ? "›" : " "} ${o.text}${o.enabled ? "" : badDraft && (o.key === "session" || o.key === "pc") ? this.copy.invalid : this.copy.noChange}`, `    ${o.note}`]), ...wrap(this.copy.NEXT, w), ...msg];
			return { head, body, foot: wrap(this.copy.select, w) };
		}
		const c = this.confirm(d, w, rows);
		if (!c.ok) return { head: [this.copy.confirm], body: wrap(this.copy.cannotShow, w), foot: wrap(this.copy.back, w) };
		return { head: [this.copy.confirm], body: [...c.top, ...c.ba, ...wrap(this.copy.NEXT, w), ...wrap(c.note, w), ...msg], foot: c.foot };
	}
}

export function registerMapping(pi: ExtensionAPI, mapping: Mapping): (event: { reason?: string } | undefined, ctx: { sessionManager?: { getSessionId?: () => string } } | undefined) => void {
	const command: Parameters<ExtensionAPI["registerCommand"]>[1] = {
		handler: async (args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") {
				ctx.ui?.notify?.(mappingLabels[getUiLanguage()].TERMINAL_ONLY, "info");
				return;
			}
			const state = mapping.open(ctx.sessionManager?.getSessionId?.());
			const arg = args.trim();
			if (arg && !state.rows.some((r) => r.role === arg)) {
				ctx.ui.notify(mappingLabels[getUiLanguage()].UNKNOWN_ROLE, "warning");
				return;
			}
			const tuiModule = (await import("@earendil-works/pi-tui").catch(() => ({}))) as { matchesKey?: unknown };
			const matchesKey = typeof tuiModule.matchesKey === "function" ? (tuiModule.matchesKey as (data: string, key: string) => boolean) : undefined;
			await ctx.ui.custom((tui: { terminal?: { rows?: number }; requestRender(): void }, _theme: unknown, _kb: unknown, done: () => void) => {
				const screen = new MappingScreen(
					mapping,
					state,
					{ rows: () => tui.terminal?.rows ?? 24, done: () => done(), requestRender: () => tui.requestRender(), ...(matchesKey ? { matches: matchesKey } : {}) },
					arg || undefined,
				);
				return { render: (w: number) => screen.render(w), handleInput: (data: string) => screen.handleInput(data), invalidate: () => {} };
			});
		},
	};
	let language = getUiLanguage();
	const register = () => pi.registerCommand("mapping", { ...command, description: mappingLabels[language].description });
	register();
	return (event, ctx) => {
		// Task binds before UX. Share a single preference snapshot for this host event.
		const next = startUiSession(uiAgentDir(), ctx?.sessionManager?.getSessionId?.(), event?.reason === "reload", event).session.language;
		if (next !== language) {
			language = next;
			register();
		}
	};
}
