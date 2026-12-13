/**
 * The /mapping command and its terminal screen (docs/specs/2026-12-14-mapping-design.md). Plain text only (no color needed), widths are
 * counted in terminal columns (Hangul and CJK take two), every line is cut to the width it is given. Copy is Korean and English side by side.
 * Keys: list ↑↓ Enter Esc; edit ↑↓ Space(add/remove) u/d(order) 1-9(regular weight) r(regular/backup) l(link stages) Tab(stage) Enter Esc.
 * Nothing is saved before the scope step and the final Enter; only keys typed in this screen can save.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { isDeepStrictEqual } from "node:util";

import { allowedModels, hasPlacement, placementOf, plain, type Mapping, type MappingState, type Placement, type RoleView, type SaveResult, type Source, type Stage, type StageView } from "./role-mapping.ts";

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

const ROLE_KO: Record<string, string> = {
	planner: "기획",
	backend: "백엔드",
	debugger: "디버거",
	reviewer: "검토자",
	verifier: "검증자",
	"security-reviewer": "보안 검토",
	frontend: "프런트엔드",
	designer: "디자이너",
	explore: "탐색",
	librarian: "자료 조사",
	devops: "데브옵스",
	qa: "검수",
};
const roleName = (role: string): string => ROLE_KO[role] ?? plain(role);

const SOURCE: Record<Source, { full: string; short: string }> = {
	default: { full: "기본 default", short: "기본" },
	pc: { full: "이 PC this PC", short: "PC" },
	session: { full: "이번 세션 session", short: "세션" },
	task: { full: "작업 설정 task cfg", short: "작업" },
};
const TERMINAL_ONLY = "/mapping은 터미널에서만 편집할 수 있습니다. / /mapping edits only in the terminal.";
const UNKNOWN_ROLE = "알 수 없는 역할입니다. 사용법: /mapping [역할] / Unknown role. Usage: /mapping [role]";
const PROBLEM: Record<string, string> = {
	"unknown-role": "없는 역할 / unknown role",
	"unknown-model": "없는 모델 / unknown model",
	duplicate: "중복 / duplicate",
	"empty-list": "후보가 비어 있음 / empty list",
	"bad-weight": "비율은 1~9 정수 / weight must be 1-9",
	"rotation-not-in-both": "교대 모델은 일반·고난도 양쪽에 필요 / rotation models must be in both stages",
	"model-not-allowed": "이 역할에 쓸 수 없는 모델 / not allowed for this role",
	"no-rotation": "이 역할은 자유 교대를 지원하지 않음 / this role has no free rotation",
};
const ERROR: Record<string, string> = {
	conflict: "다른 창에서 설정이 바뀌어 저장하지 않았습니다. 다시 확인하세요. / Settings changed elsewhere; nothing was saved. Review again.",
	busy: "다른 저장이 진행 중입니다. 잠시 후 다시 하세요. / Another save is running; try again shortly.",
	"unsafe-target": "개인 설정 파일 경로가 안전하지 않아 저장하지 않았습니다. / The personal file path is not safe to write; nothing was saved.",
	"bad-json": "개인 설정 JSON이 올바르지 않아 덮어쓰지 않았습니다. / The personal file is not valid JSON; not overwritten.",
	"bad-shape": "개인 설정 형식이 달라 덮어쓰지 않았습니다. / The personal file has an unexpected shape; not overwritten.",
	"unknown-version": "개인 설정 버전을 몰라 덮어쓰지 않았습니다. / Unknown personal file version; not overwritten.",
	"write-failed": "저장에 실패했습니다. 기존 설정은 그대로입니다. / Save failed; the existing settings are unchanged.",
	"verify-failed": "저장 검증에 실패했습니다. 기존 설정은 그대로입니다. / Verification failed; the existing settings are unchanged.",
	inactive: "이 실행 환경은 역할 표를 쓰지 않아 적용할 수 없습니다. / This run does not use the role table; cannot apply.",
	"task-config": "별도 작업 설정이 이 역할을 정해서 바꾸지 않았습니다. / A separate task config decides this role; nothing changed.",
	"no-session": "세션 ID를 알 수 없어 세션 변경을 할 수 없습니다. / No session id; a session-only change is not possible.",
	"no-path": "개인 설정 경로가 없어 이 PC에 저장할 수 없습니다. / No personal config path; cannot save to this PC.",
	table: "역할 표를 읽을 수 없습니다. / The role table is unusable.",
};
const INACTIVE: Record<string, string> = {
	mode: "이 실행 환경은 역할 표로 모델을 고르지 않습니다(읽기 전용). / This run does not pick models by the role table (read-only).",
	table: "역할 표를 읽을 수 없습니다(읽기 전용). / The role table is unusable (read-only).",
};
const OK = {
	session: "이번 세션의 다음 새 작업부터 적용됩니다. 종료·세션 전환·재로딩 시 사라집니다. / Applies to this session's next new tasks; gone on exit, session switch or reload.",
	pc: "이 PC에 저장했습니다. 다음 새 작업부터 적용됩니다. / Saved on this PC; applies from the next new task.",
	restore: "기본값으로 복원했습니다. 다음 새 작업부터 적용됩니다. / Default restored; applies from the next new task.",
	release: "이번 세션 변경을 해제했습니다. / Session change released.",
	none: "변경 없음. / No change.",
};
const NEXT = "다음 새 작업부터 적용 · 진행 중 작업 유지 · 이어 할 때 허용 후보 재확인 / from the next new task; running tasks unchanged; resume rechecks model eligibility";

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
const CONFIRM_FOOT = "Enter 확인 confirm   Esc 이전 back";
const CANNOT_SHOW = "변경 전후를 볼 수 없어 저장하지 않습니다. 창을 키우세요(Esc 이전) / Before and after cannot be shown, so nothing is saved. Enlarge the terminal (Esc back).";
const stageText = (s: StageView, role: string): string => {
	if (role === VERIFIER) return `조건부 후보 conditional: ${[...s.regular, ...s.fallback].map((r) => r.label).join(" · ") || "—"}`;
	const names = s.regular.map((r) => r.label).join(" · ") || "—";
	const ratio = s.regular.length > 1 ? ` ${s.regular.map((r) => r.weight).join(":")}` : "";
	return `${names}${ratio}${s.fallback.length ? ` + 예비 backup ${s.fallback.map((f) => f.label).join(" · ")}` : ""}`;
};
const viewText = (v: RoleView): string => (v.differs ? `일반 normal ${stageText(v.other, v.role)} / 고난도 hard ${stageText(v.hard, v.role)}` : `일반·고난도 ${stageText(v.other, v.role)}`);
const LIMIT = { login: "로그인 필요 login needed", rest: "한도 대기 limit wait", unregistered: "등록 안 됨 not registered" };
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

	constructor(mapping: Mapping, state: MappingState, io: ScreenIO, startRole?: string) {
		this.mapping = mapping;
		this.state = state;
		this.io = io;
		if (state.changedElsewhere) this.message = "다른 창에서 설정이 바뀌어 다시 불러왔습니다. / Settings changed in another window; reloaded.";
		if (startRole) this.startEdit(startRole);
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
			this.message = INACTIVE[this.state.inactive] ?? INACTIVE.table;
			return;
		}
		if (!v.editable) {
			this.message = ERROR["task-config"];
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
			if (d.linked) this.message = "일반·고난도 연결 중: l로 풀면 따로 편집 / linked: press l to edit stages separately";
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
			if (problem && first < 0) this.message = PROBLEM[problem] ?? problem;
			else {
				this.screen = "scope";
				this.option = problem ? first : 0;
				this.message = problem ? (PROBLEM[problem] ?? problem) : "";
			}
		} else if (!it) return;
		else if (this.is(data, "space") || this.is(data, "a")) {
			const inRotation = d.p.rotation.some(([id]) => id === it.id);
			if (it.inList && !d.linked && inRotation) this.message = PROBLEM["rotation-not-in-both"];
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
				this.message = PROBLEM["no-rotation"];
				return;
			}
			if (d.linked && !it.inList) for (const list of this.lists(d)) list.push(it.id);
			if (!d.p.hard.includes(it.id) || !d.p.other.includes(it.id)) {
				this.message = PROBLEM["rotation-not-in-both"];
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
			{ key: "session", text: "이번 세션만 this session only", note: "종료·세션 전환·재로딩 시 사라짐 / gone on exit, switch, reload", enabled: dirty },
			{ key: "pc", text: "이 PC에 계속 keep on this PC", note: "재시작 후에도 유지 / kept after restart", enabled: pcDirty },
		];
		if (v?.source === "session") out.push({ key: "release", text: "이번 변경 해제 release session change", note: "개인 설정 또는 기본값이 다시 보임 / shows the personal or default setting", enabled: true });
		if (hasPlacement(this.state.snap?.json ?? {}, d.role) || v?.source === "session") out.push({ key: "restore", text: "기본값 복원 restore default", note: "이 역할의 개인 배치와 임시 변경 제거 / removes this role's personal and session change", enabled: true });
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
			this.message = res.unchanged ? OK.none : OK[action];
			this.drafts.delete(d.role);
			this.editing = undefined;
			this.screen = "list";
			this.cursor = Math.max(0, this.state.rows.findIndex((r) => r.role === d.role));
		} else {
			this.message = res.problem ? (PROBLEM[res.problem] ?? res.problem) : (ERROR[res.error] ?? ERROR["write-failed"]);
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
						this.message = bad ? (PROBLEM[bad] ?? bad) : OK.none;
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
		return { lines: [`변경 전 before: ${before ? viewText(before) : "—"}`, `변경 후 after : ${after ? viewText(after) : "—"}`], shown: !!before && !!after };
	}
	/** Confirm only when the role, scope, before/after, and effective time are all visible. */
	private confirm(d: Draft, w: number, rows: number): { ok: boolean; note: string; top: string[]; ba: string[]; foot: string[] } {
		const o = this.options(d).find((x) => x.key === this.pending);
		const top = [`역할 role: ${roleName(d.role)} · ${plain(d.role)}`, `범위 scope: ${o?.text ?? ""}`].flatMap((l) => wrap(l, w));
		const { lines, shown } = this.ba(d, this.pending);
		const ba = lines.flatMap((l) => wrap(l, w));
		const foot = wrap(CONFIRM_FOOT, w);
		return { ok: shown && top.length + ba.length + wrap(NEXT, w).length <= rows - 1 - foot.length, note: o?.note ?? "", top, ba, foot };
	}

	private parts(w: number, rows: number): { head: string[]; body: string[]; foot: string[] } {
		const msg = this.message ? wrap(`! ${this.message}`, w) : [];
		const wrapAll = (ls: string[]): string[] => ls.flatMap((l) => wrap(l, w));
		if (this.screen === "list" || this.screen === "discard") {
			const all = this.state.rows;
			const pc = all.filter((r) => r.source === "pc").length;
			const head = [`역할별 모델 role models   ${all.length}개 역할 · 개인 설정 ${pc}개 / ${all.length} roles · ${pc} personal`];
			const wideLayout = w >= 76;
			const foot = this.screen === "discard"
				? wrap("수정 중인 내용을 버리고 닫을까요? y 닫기 / 다른 키 계속 / Discard unsaved edits and close? y close, other key continue", w)
				: [...wrap("↑↓ 이동 move   Enter 편집 edit   Esc 닫기 close", w), ...wrap("일반·고난도 동일 same · * 고난도 다름 hard differs · 순환 시작점은 매번 달라질 수 있음 start model may vary", w)];
			const cur = all[this.cursor];
			const detail: string[] = [];
			if (cur) {
				detail.push(`${roleName(cur.role)} · ${plain(cur.role)}   ${SOURCE[cur.source].full}`, viewText(cur));
				if (cur.limits.length || cur.taskDependent) detail.push(`제한 limits: ${[...cur.limits.map((l) => `${l.label} ${LIMIT[l.kind]}`), ...(cur.taskDependent ? ["작업에 따라 결정 decided per task"] : [])].join(" · ")}`);
				if (!cur.editable) detail.push(ERROR["task-config"]);
				if (this.state.inactive) detail.push(INACTIVE[this.state.inactive] ?? INACTIVE.table);
			}
			const lead = wideLayout ? [pad("", 2) + pad("역할 role", 12) + " " + pad("정규 모델 / 비율 regular / ratio", Math.max(8, w - 2 - 12 - 12 - 14 - 3)) + " " + pad("예비 backup", 12) + " " + "범위 scope"] : [];
			const room = Math.max(1, rows - head.length - lead.length - foot.length - msg.length - Math.min(detail.length, 3));
			const size = Math.min(all.length, room);
			const start = windowStart(all.length, this.cursor, size);
			const body = all.slice(start, start + size).map((r, i) => {
				const mark = start + i === this.cursor ? "›" : " ";
				const cand = r.role === VERIFIER;
				const models = cand
					? `조건부 ${[...r.other.regular, ...r.other.fallback].map((x) => x.label).join(wideLayout ? " · " : "·") || "—"}${r.differs ? "*" : ""}`
					: `${r.other.regular.map((x) => x.label).join(wideLayout ? " · " : "·") || "—"}${r.other.regular.length > 1 ? ` ${r.other.regular.map((x) => x.weight).join(":")}` : ""}${r.differs ? "*" : ""}`;
				if (!wideLayout) return `${mark} ${pad(roleName(r.role), 8)} ${models} ${SOURCE[r.source].short}`;
				const fallback = cand ? "—" : r.other.fallback.map((x) => x.label).join("·") || "—";
				return `${mark} ${pad(roleName(r.role), 12)} ${pad(models, Math.max(8, w - 2 - 12 - 12 - 14 - 3))} ${pad(fallback, 12)} ${SOURCE[r.source].full}`;
			});
			return { head, body: [...lead, ...body, ...wrapAll(detail), ...msg], foot };
		}
		const d = this.draft;
		if (!d) return { head: [], body: [], foot: [] };
		const roleId = plain(d.role);
		const baFor = (action?: Action): string[] => this.ba(d, action).lines;
		if (this.screen === "edit") {
			const items = this.items(d);
			const stageName = d.linked ? "일반·고난도 공통 both stages" : d.stage === "other" ? "일반 normal" : "고난도 hard";
			const head = [`${roleName(d.role)} · ${roleId} 편집 edit   [${stageName}]`];
			const foot = wrap(
				d.role === VERIFIER
					? "↑↓ 이동 Space 추가/제거 u/d 순서 l 연결 Tab 단계 Enter 저장 Esc 목록 / ↑↓ move Space add/remove u/d order l link Tab stage Enter save Esc list"
					: "↑↓ 이동 Space 추가/제거 u/d 순서 1-9 비율 r 정규/예비 l 연결 Tab 단계 Enter 저장 Esc 목록 / ↑↓ move Space add/remove u/d order 1-9 weight r regular/backup l link Tab stage Enter save Esc list",
				w,
			);
			const tail = [...wrapAll(baFor()), ...(d.p.rotation.length ? [`교대 비율은 일반·고난도 공통 / rotation ratio is shared by both stages`] : []), ...msg];
			const room = Math.max(1, rows - head.length - foot.length - Math.min(tail.length, 4));
			const start = windowStart(items.length, this.row, room);
			const body = items.slice(start, start + room).map((it, i) => {
				const rot = d.p.rotation.find(([id]) => id === it.id);
				const n = d.p[d.linked ? "other" : d.stage].indexOf(it.id) + 1;
				const state = !it.inList ? "추가 가능 available" : d.role === VERIFIER ? "조건부 conditional" : rot ? `정규 regular ×${rot[1]}` : "예비 backup";
				return `${start + i === this.row ? "›" : " "} ${it.inList ? String(n).padStart(2) : " +"} ${this.label(it.id)}  ${state}`;
			});
			return { head, body: [...body, ...tail], foot };
		}
		if (this.screen === "scope") {
			const opts = this.options(d);
			const badDraft = !!this.mapping.check(this.state, d.role, d.p);
			const head = [`${roleName(d.role)} · ${roleId} 저장 범위 save scope`];
			const body = [...wrapAll(baFor(opts[this.option]?.key)), ...opts.flatMap((o, i) => [`${i === this.option ? "›" : " "} ${o.text}${o.enabled ? "" : badDraft && (o.key === "session" || o.key === "pc") ? " (저장 불가 invalid)" : " (변경 없음 no change)"}`, `    ${o.note}`]), ...wrap(NEXT, w), ...msg];
			return { head, body, foot: wrap("↑↓ 이동 move   Enter 선택 select   Esc 이전 back", w) };
		}
		const c = this.confirm(d, w, rows);
		if (!c.ok) return { head: ["저장 확인 confirm"], body: wrap(CANNOT_SHOW, w), foot: wrap("Esc 이전 back", w) };
		return { head: ["저장 확인 confirm"], body: [...c.top, ...c.ba, ...wrap(NEXT, w), ...wrap(c.note, w), ...msg], foot: c.foot };
	}
}

export function registerMapping(pi: ExtensionAPI, mapping: Mapping): void {
	pi.registerCommand("mapping", {
		description: "Show and edit the model of each role · 역할별 모델 확인·수정 (/mapping [role])",
		handler: async (args, ctx) => {
			if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui?.custom !== "function") {
				ctx.ui?.notify?.(TERMINAL_ONLY, "info");
				return;
			}
			const state = mapping.open(ctx.sessionManager?.getSessionId?.());
			const arg = args.trim();
			if (arg && !state.rows.some((r) => r.role === arg)) {
				ctx.ui.notify(UNKNOWN_ROLE, "warning");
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
	});
}
