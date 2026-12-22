/**
 * xiegent-bg: background bash jobs for the lead, with a completion notification.
 * A sub of the xiegent-ux group (loaded by extensions/xiegent-ux/index.ts via runGroup).
 *
 * - `bg_run({command, label, timeout_sec?, cwd?})` starts `bash -c <command>` in its own log file
 *   under os.tmpdir()/xiegent-bg/ and returns {id, log} at once. stdout and stderr both go to the log.
 * - When the job ends (exit, timeout, stop) ONE notification is sent as
 *   {customType:"xiegent-bg:completion"} with triggerTurn: pi steers it into a running turn, holds it while
 *   agent_settled handlers run, and otherwise starts a turn. The text carries id, label, status, elapsed time,
 *   the log path, the command (cut at 300 characters) and the log tail (tail.ts).
 * - `bg_stop({id})` kills the job's process tree; the job then reports "stopped" and no exit notice.
 * - At most 8 jobs run at once; `session_shutdown` kills whatever is left, except on /reload: then the
 *   running jobs, the id sequence and the completion route pass to the reloaded copy of this extension
 *   (shared through globalThis, see BgReloadSlot), so a job keeps running and still sends its one notice.
 *
 * Lead only (PI_TASK_DEPTH 0): children keep to their mailbox and their own bash.
 */
import { getUiLanguage, type UiLanguage } from "../../shared/ui-language.ts";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { redactText } from "../../shared/redact.ts";
import { bgRunShellCall } from "../../shared/shell-call.ts";
import { taskDepth } from "../../shared/task-env.ts";
import { registerBgSnapshot } from "../../shared/handoff-state.ts";
import { getGitLifecycleState } from "../../shared/git-lifecycle.ts";
import { noteWakeQueued, registerWakeSource } from "../../shared/wake-state.ts";
import { MAX_RUNNING, type BgJob, type TerminalStatus, createJobRegistry } from "./registry.ts";
import { killTree, spawnLoggedJob } from "./process.ts";
import { tailLog } from "./tail.ts";

const WIDGET_KEY = "xiegent-bg";
const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const RECENT_MS = 8000;
type Fg = (color: string, text: string) => string;
/** Structural slice of ctx.ui used here (the host-stub types keep ctx at the boundary). */
type BgWidgetUi = {
	setWidget(
		key: string,
		factory: ((tui: { requestRender(): void }, theme: { fg(color: string, text: string): string }) => { render(width: number): string[]; invalidate(): void }) | undefined,
		options?: { placement?: "aboveEditor" | "belowEditor" },
	): void;
};

const DEFAULT_TIMEOUT_SEC = 1800;
const MAX_TIMEOUT_SEC = 7200;
const NO_POLLING = "You will get an xiegent-bg:completion notice when it ends. Do not poll with sleep or tail; do other work.";
const COMMAND_MAX = 300;

function logDir(): string {
	return path.join(os.tmpdir(), "xiegent-bg");
}

/** Elapsed time of a job the way the task notifications write it: 12s, 3m05s. */
function elapsedText(job: BgJob): string {
	const sec = Math.max(0, Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000));
	return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m${String(sec % 60).padStart(2, "0")}s`;
}

/** `exit 0` / `exit 1` / `timeout` / `stopped` / `spawn-error`. */
function statusText(job: BgJob): string {
	if (job.status === "exit") return `exit ${job.exitCode ?? "?"}`;
	return job.status;
}

/** Untrusted label -> one safe display line: mask secrets first, then strip ANSI/control chars. */
function cleanLabel(job: BgJob): string {
	const cleaned = redactText(job.label)
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, " ")
		.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, " ")
		.replace(/[\x00-\x1f\x7f]+/g, " ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 80);
	return cleaned || job.id;
}

function statusLine(job: BgJob, fg: Fg, frame: number): string {
	const label = cleanLabel(job);
	if (job.status === "starting" || job.status === "running") {
		const icon = fg("accent", SPINNER[frame % SPINNER.length]);
		const parts = [fg("text", label), fg("muted", "bg"), fg("muted", job.id)];
		if (job.status === "starting") parts.push(fg("muted", "starting"));
		parts.push(fg("muted", elapsedText(job)));
		return ` ${icon} ${parts.join(fg("muted", " · "))}`;
	}
	let icon: string;
	let statusPart: string;
	if (job.status === "exit" && job.exitCode === 0) {
		icon = fg("success", "✓");
		statusPart = fg("success", "done");
	} else if (job.status === "stopped") {
		icon = fg("muted", "⊘");
		statusPart = fg("muted", "stopped");
	} else {
		icon = fg("error", "✗");
		statusPart = fg("error", statusText(job));
	}
	const parts = [fg("text", label), fg("muted", "bg"), fg("muted", job.id), statusPart, fg("muted", elapsedText(job))];
	return ` ${icon} ${parts.join(fg("muted", " · "))}`;
}

// ---- Jobs a session shutdown killed (docs/specs/2026-11-22-bg-shutdown-notice-design.md &
// docs/specs/2026-11-22-bg-stopped-records-design.md): each session_shutdown writes its own
// TMP->REC file under ~/.xiegent/bg-stopped, and a UI session claims matching cwd files atomically
// via renameSync before announcing once. The label is untrusted text that reaches the model (R3).
const STOPPED_DIR_NAME = "bg-stopped";
const STOPPED_FILE_NAME = "bg-stopped-by-shutdown.jsonl";
const STOPPED_CUSTOM_TYPE = "xiegent-bg:stopped-by-shutdown";
const STOPPED_MAX_FILE_BYTES = 1024 * 1024;
const STOPPED_MAX_WRITE_BYTES = 48 * 1024;
const STOPPED_MAX_READ_BYTES = 64 * 1024;
const STOPPED_MAX_FILES = 200;
const STOPPED_MAX_LINE_BYTES = 8 * 1024;
const STOPPED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STOPPED_LEFTOVER_AGE_MS = 60 * 60 * 1000;
const STOPPED_MAX_SHOWN = 8;
const STOPPED_TEXT_MAX = 2000;
const STOPPED_LABEL_STORE_MAX = 1000;
const STOPPED_AGENT_TAIL = " No completion notice will arrive. Check the log and re-run if needed.";

const REC_RE = /^(\d{13})-(\d{1,10})-([0-9a-f]{8})\.jsonl$/;
const TMP_RE = /^\.tmp-(\d{13})-(\d{1,10})-([0-9a-f]{8})\.jsonl$/;
const CLAIM_RE = /^(\d{13})-(\d{1,10})-([0-9a-f]{8})\.jsonl\.claim-(\d{13})-(\d{1,10})-([0-9a-f]{8})$/;
const LEGACY_CLAIM_RE = /^legacy\.claim-(\d{13})-(\d{1,10})-([0-9a-f]{8})$/;

export interface StoppedRecord {
	v: 1;
	id: string;
	label: string;
	sessionCwd: string;
	startedAt: number;
	stoppedAt: number;
	logPath: string;
	reason: string;
}

/** Computed on every call (never cached): the tests' hermetic HOME/USERPROFILE must apply (R4). */
export function stoppedRecordFile(): string {
	return path.join(os.homedir(), ".xiegent", STOPPED_FILE_NAME);
}

/** Computed on every call (never cached): per-session stopped record directory D. */
export function stoppedRecordsDir(): string {
	return path.join(os.homedir(), ".xiegent", STOPPED_DIR_NAME);
}

/** Pure win32 cwd normalization branch, separated so all platforms can unit-test it (S12). */
export function normalizeWin32Cwd(p: string): string {
	// `\\?\UNC\srv\share` first, so it becomes `\\srv\share` and not `UNC\srv\share`.
	if (p.startsWith("\\\\?\\UNC\\")) p = `\\\\${p.slice(8)}`;
	else if (p.startsWith("\\\\?\\")) p = p.slice(4);
	return p.toLowerCase();
}

/** The one canonical form used to record and to compare a session cwd (R5). */
export function canonicalSessionCwd(cwd: string, platform: NodeJS.Platform = process.platform): string {
	let p: string;
	try {
		p = fs.realpathSync.native(cwd);
	} catch {
		p = path.resolve(cwd);
	}
	return platform === "win32" ? normalizeWin32Cwd(p) : p;
}

const ANSI_SEQUENCES: RegExp[] = [
	/\x1b\[[0-?]*[ -/]*[@-~]/g, // 7-bit CSI
	/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, // OSC up to BEL or ST
	/\x1b[PX^_][\s\S]*?(?:\x1b\\|$)/g, // DCS, SOS, PM, APC up to ST
	/\u009b[0-?]*[ -/]*[@-~]/g, // 8-bit CSI
	/\u009d[^\x07\u009c]*(?:\x07|\u009c)?/g, // 8-bit OSC
	/[\u0090\u0098\u009e\u009f][\s\S]*?(?:\u009c|$)/g, // 8-bit DCS, SOS, PM, APC
	/\x1b[ -/]*[0-~]/g, // other ESC sequences: intermediates then one final byte (ESC c, ESC 7, ESC ( B, ...)
];
// C0, DEL, C1 (NEL included), line/paragraph separators, bidi controls, zero-width and direction marks, BOM.
const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200b-\u200f\ufeff]/g;

function cutCodePoints(s: string, max: number): string {
	const cps = Array.from(s);
	return cps.length > max ? `${cps.slice(0, max - 1).join("")}…` : s;
}

/** R3 steps 1-5: mask, drop ANSI, blank control/bidi characters, squeeze spaces, mask again. Never cuts. */
function maskStoppedText(raw: string): string {
	let s = redactText(raw);
	for (const re of ANSI_SEQUENCES) s = s.replace(re, " ");
	s = s.replace(/\x1b/g, " ").replace(INVISIBLE, " ");
	s = s.replace(/\s+/g, " ").trim();
	// A secret split by a control character is whole again only after the squeeze ("PRIVATE  KEY" -> "PRIVATE KEY"),
	// so the second mask runs after it, and always before anything is cut.
	return redactText(s);
}

/** R3 steps 1-6: the full mask, then the cut. */
function cleanStoppedField(raw: string, max: number): string {
	return cutCodePoints(maskStoppedText(raw), max);
}

/** R3 step 7, agent text only (after the cut, so no entity is split by the field cut). */
function escapeForAgent(s: string): string {
	return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** The approved preview's wording: 12초, 1분 12초, 2시간 5분. */
export function koreanDuration(ms: number): string {
	const sec = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
	if (sec < 60) return `${sec}초`;
	if (sec < 3600) return `${Math.floor(sec / 60)}분 ${sec % 60}초`;
	return `${Math.floor(sec / 3600)}시간 ${Math.floor((sec % 3600) / 60)}분`;
}

/** English duration for the agent-facing stopped notice: 12s, 1m 12s, 2h 5m. */
function englishDuration(ms: number): string {
	const sec = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
	if (sec < 60) return `${sec}s`;
	if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
	return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

/** One stored line -> a record, or undefined for a broken/oversized/ill-typed line (R3 filter, R4). */
function parseStoppedLine(line: string): StoppedRecord | undefined {
	if (Buffer.byteLength(line, "utf8") > STOPPED_MAX_LINE_BYTES) return undefined;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch {
		return undefined;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
	const o = parsed as Record<string, unknown>;
	if (o.v !== 1) return undefined;
	if (typeof o.id !== "string" || !/^b\d{1,6}$/.test(o.id)) return undefined;
	if (typeof o.label !== "string" || o.label.length > 4096) return undefined;
	if (typeof o.logPath !== "string" || o.logPath.length > 1024) return undefined;
	if (typeof o.sessionCwd !== "string" || o.sessionCwd === "" || o.sessionCwd.length > 4096) return undefined;
	if (typeof o.startedAt !== "number" || !Number.isFinite(o.startedAt)) return undefined;
	if (typeof o.stoppedAt !== "number" || !Number.isFinite(o.stoppedAt)) return undefined;
	const reason = typeof o.reason === "string" ? o.reason.slice(0, 32) : "";
	return { v: 1, id: o.id, label: o.label, sessionCwd: o.sessionCwd, startedAt: o.startedAt, stoppedAt: o.stoppedAt, logPath: o.logPath, reason };
}

function stamp13(ms: number): string {
	const safe = Number.isFinite(ms) ? Math.min(9_999_999_999_999, Math.max(0, Math.floor(ms))) : 0;
	return String(safe).padStart(13, "0");
}

function randomHex8(): string {
	return crypto.randomBytes(4).toString("hex");
}

function safePid(): string {
	return String(Math.max(0, Math.floor(process.pid))).slice(0, 10) || "0";
}

function isRegularDir(dir: string): boolean {
	let st: fs.Stats;
	try {
		st = fs.lstatSync(dir);
	} catch (err) {
		if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") return false;
		try {
			fs.mkdirSync(dir, { recursive: true });
			st = fs.lstatSync(dir);
		} catch {
			return false;
		}
	}
	return st.isDirectory() && !st.isSymbolicLink();
}

function writeRecChunks(dir: string, lines: string[], stampMs: number): void {
	if (lines.length === 0) return;
	const stamp = stamp13(stampMs);
	const pid = safePid();
	let chunk: string[] = [];
	let chunkBytes = 0;

	const flush = () => {
		if (chunk.length === 0) return;
		const hex = randomHex8();
		const tmpPath = path.join(dir, `.tmp-${stamp}-${pid}-${hex}.jsonl`);
		const recPath = path.join(dir, `${stamp}-${pid}-${hex}.jsonl`);
		const payload = `${chunk.join("\n")}\n`;
		chunk = [];
		chunkBytes = 0;
		try {
			fs.writeFileSync(tmpPath, payload, { flag: "wx", mode: 0o600 });
			fs.renameSync(tmpPath, recPath);
		} catch {
			try {
				fs.unlinkSync(tmpPath);
			} catch {}
		}
	};

	for (const line of lines) {
		const lineBytes = Buffer.byteLength(`${line}\n`, "utf8");
		if (chunk.length > 0 && chunkBytes + lineBytes > STOPPED_MAX_WRITE_BYTES) {
			flush();
		}
		chunk.push(line);
		chunkBytes += lineBytes;
	}
	flush();
}

interface RecEntry {
	name: string;
	fullPath: string;
	stamp: string;
	size: number;
}

function listRecFiles(dir: string): RecEntry[] {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const recs: RecEntry[] = [];
	for (const name of names) {
		const m = REC_RE.exec(name);
		if (!m) continue;
		const fullPath = path.join(dir, name);
		try {
			const st = fs.lstatSync(fullPath);
			if (!st.isFile() || st.isSymbolicLink()) continue;
			recs.push({ name, fullPath, stamp: m[1], size: st.size });
		} catch {}
	}
	recs.sort((a, b) => (a.stamp < b.stamp ? -1 : a.stamp > b.stamp ? 1 : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	return recs;
}

function pruneExcessRecFiles(dir: string, recs: RecEntry[] = listRecFiles(dir)): RecEntry[] {
	if (recs.length <= STOPPED_MAX_FILES) return recs;
	const excess = recs.length - STOPPED_MAX_FILES;
	for (let i = 0; i < excess; i++) {
		try {
			fs.unlinkSync(recs[i].fullPath);
		} catch {}
	}
	return recs.slice(excess);
}

function cleanLeftovers(dir: string, now: number): void {
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return;
	}
	for (const name of names) {
		let m = TMP_RE.exec(name);
		let tsStr = m ? m[1] : undefined;
		if (tsStr === undefined && (m = CLAIM_RE.exec(name))) tsStr = m[4];
		if (tsStr === undefined && (m = LEGACY_CLAIM_RE.exec(name))) tsStr = m[1];
		if (tsStr === undefined) continue;
		const ts = Number(tsStr);
		if (!(now - ts > STOPPED_LEFTOVER_AGE_MS)) continue;
		const fullPath = path.join(dir, name);
		try {
			const st = fs.lstatSync(fullPath);
			if (!st.isFile() || st.isSymbolicLink()) continue;
			fs.unlinkSync(fullPath);
		} catch {}
	}
}

function migrateLegacyFile(dir: string, now: number): void {
	const legacyFile = stoppedRecordFile();
	let st: fs.Stats;
	try {
		st = fs.lstatSync(legacyFile);
	} catch {
		return;
	}
	if (!st.isFile() || st.isSymbolicLink()) return;
	if (st.size > STOPPED_MAX_FILE_BYTES) {
		try {
			fs.unlinkSync(legacyFile);
		} catch {}
		return;
	}
	const claimPath = path.join(dir, `legacy.claim-${stamp13(now)}-${safePid()}-${randomHex8()}`);
	try {
		fs.renameSync(legacyFile, claimPath);
	} catch {
		return;
	}
	try {
		let raw: string;
		try {
			raw = fs.readFileSync(claimPath, "utf8");
		} catch {
			return;
		}
		const byCwd = new Map<string, { lines: string[]; latestAt: number }>();
		for (const line of raw.split(/\r?\n/)) {
			if (line.trim() === "") continue;
			const rec = parseStoppedLine(line);
			if (!rec || now - rec.stoppedAt > STOPPED_MAX_AGE_MS) continue;
			let group = byCwd.get(rec.sessionCwd);
			if (!group) {
				group = { lines: [], latestAt: rec.stoppedAt };
				byCwd.set(rec.sessionCwd, group);
			}
			group.lines.push(JSON.stringify(rec));
			if (rec.stoppedAt > group.latestAt) group.latestAt = rec.stoppedAt;
		}
		for (const group of byCwd.values()) {
			writeRecChunks(dir, group.lines, group.latestAt);
		}
	} finally {
		try {
			fs.unlinkSync(claimPath);
		} catch {}
	}
}

/** R1/R6-1: write this shutdown's killed jobs to a TMP->REC file under D and cap at 200 REC files. Never throws. */
export function recordStoppedJobs(
	killed: readonly Pick<BgJob, "id" | "label" | "startedAt" | "logPath">[],
	cwd: string | undefined,
	reason: string,
	now: number = Date.now(),
): void {
	if (killed.length === 0 || typeof cwd !== "string" || cwd === "") return;
	try {
		const dir = stoppedRecordsDir();
		if (!isRegularDir(dir)) return;
		const sessionCwd = canonicalSessionCwd(cwd);
		// Mask the whole label (all of R3 1-5) BEFORE the storage cut: a cut first could drop a split key's END marker.
		const lines = killed.map((job) =>
			JSON.stringify({ v: 1, id: job.id, label: cutCodePoints(maskStoppedText(job.label), STOPPED_LABEL_STORE_MAX), sessionCwd, startedAt: job.startedAt, stoppedAt: now, logPath: job.logPath, reason: reason.slice(0, 32) }),
		);
		writeRecChunks(dir, lines, now);
		pruneExcessRecFiles(dir);
	} catch {
		// Best-effort: a lost record only means a lost notice.
	}
}

function stoppedItem(rec: StoppedRecord, forAgent: boolean, language: UiLanguage = "ko"): string {
	const label = cleanStoppedField(rec.label, 120);
	const log = cleanStoppedField(rec.logPath, 300);
	if (forAgent) {
		return `${rec.id} '${escapeForAgent(label)}' (ran ${englishDuration(rec.stoppedAt - rec.startedAt)}, log: ${escapeForAgent(log)})`;
	}
	if (language === "en") return `${rec.id} '${label}' (ran ${englishDuration(rec.stoppedAt - rec.startedAt)}, log: ${log})`;
	return `${rec.id} '${label}' (${koreanDuration(rec.stoppedAt - rec.startedAt)} 실행, 로그: ${log})`;
}

/** The user warning and the agent line (R2/R7), each at most STOPPED_TEXT_MAX code points. */
export function buildStoppedNotice(records: StoppedRecord[], language: UiLanguage = getUiLanguage()): { user: string; agent: string } {
	const shown = records.slice(0, STOPPED_MAX_SHOWN);
	const more = records.length > shown.length ? ` 외 ${records.length - shown.length}개` : "";
	const agentMore = records.length > shown.length ? ` (+${records.length - shown.length} more)` : "";
	const allReload = records.length > 0 && records.every((r) => r.reason === "reload");
	const head = allReload
		? `[xiegent-bg] /reload로 bg 작업 ${records.length}개가 중단됨: `
		: `[xiegent-bg] 지난 세션이 닫히며 bg 작업 ${records.length}개가 중단됨: `;
	const agentHead = allReload
		? `[xiegent-bg] ${records.length} bg job(s) stopped by /reload: `
		: `[xiegent-bg] ${records.length} bg job(s) stopped when the previous session closed: `;
	const user = cutCodePoints((language === "en" ? agentHead : head) + shown.map((r) => stoppedItem(r, false, language)).join("; ") + (language === "en" ? agentMore : more), STOPPED_TEXT_MAX);
	const listMax = STOPPED_TEXT_MAX - Array.from(STOPPED_AGENT_TAIL).length;
	let list = agentHead + shown.map((r) => stoppedItem(r, true)).join("; ") + agentMore;
	if (Array.from(list).length > listMax) {
		// Cut, then drop an entity the cut left half-written (`&am`), so no raw `&` fragment remains.
		list = `${Array.from(list).slice(0, listMax - 1).join("").replace(/&[a-z]*$/, "")}…`;
	}
	return { user, agent: list + STOPPED_AGENT_TAIL };
}

/** Atomically claim one REC file by rename, parse valid/unexpired/same-cwd records, and delete the claim file. */
export function claimAndConsumeStoppedFile(filePath: string, canonicalCwd: string, now: number = Date.now()): StoppedRecord[] {
	try {
		const st = fs.lstatSync(filePath);
		if (!st.isFile() || st.isSymbolicLink()) return [];
	} catch {
		return [];
	}
	const claimPath = `${filePath}.claim-${stamp13(now)}-${safePid()}-${randomHex8()}`;
	try {
		fs.renameSync(filePath, claimPath);
	} catch {
		return [];
	}
	try {
		let raw: string;
		try {
			raw = fs.readFileSync(claimPath, "utf8");
		} catch {
			return [];
		}
		const out: StoppedRecord[] = [];
		for (const line of raw.split(/\r?\n/)) {
			if (line.trim() === "") continue;
			const rec = parseStoppedLine(line);
			if (!rec || now - rec.stoppedAt > STOPPED_MAX_AGE_MS) continue;
			if (rec.sessionCwd === canonicalCwd) out.push(rec);
		}
		return out;
	} finally {
		try {
			fs.unlinkSync(claimPath);
		} catch {}
	}
}

/** R6-2..7: migrate legacy file, clean leftovers, cap REC files, claim same-cwd REC files without rewriting others. */
export function takeStoppedNotice(cwd: string, now: number = Date.now()): { user: string; agent: string } | undefined {
	try {
		const dir = stoppedRecordsDir();
		if (!isRegularDir(dir)) return undefined;
		migrateLegacyFile(dir, now);
		cleanLeftovers(dir, now);
		const recs = pruneExcessRecFiles(dir);
		const here = canonicalSessionCwd(cwd);
		const mine: StoppedRecord[] = [];
		for (const entry of recs) {
			if (entry.size > STOPPED_MAX_READ_BYTES) {
				try {
					fs.unlinkSync(entry.fullPath);
				} catch {}
				continue;
			}
			let raw: string;
			try {
				raw = fs.readFileSync(entry.fullPath, "utf8");
			} catch {
				continue;
			}
			let firstValidCwd: string | undefined;
			for (const line of raw.split(/\r?\n/)) {
				if (line.trim() === "") continue;
				const rec = parseStoppedLine(line);
				if (!rec || now - rec.stoppedAt > STOPPED_MAX_AGE_MS) continue;
				firstValidCwd = rec.sessionCwd;
				break;
			}
			if (firstValidCwd === undefined) {
				try {
					fs.unlinkSync(entry.fullPath);
				} catch {}
				continue;
			}
			if (firstValidCwd !== here) continue;
			for (const rec of claimAndConsumeStoppedFile(entry.fullPath, here, now)) {
				mine.push(rec);
			}
		}
		return mine.length > 0 ? buildStoppedNotice(mine) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * /reload handoff, shared by every loaded copy of this module (pi loads extensions through a fresh module
 * loader on /reload, so module variables are not shared; globalThis is). A reload shutdown parks the running
 * jobs here; the reloaded copy adopts them at its session_start {reason:"reload"} and becomes the route. A
 * finish (exit, timeout) that fires in an older copy is forwarded to the route, or kept in `early` while the
 * jobs are parked and replayed on adoption. A forwarded finish carries the job object, not its id: ids start
 * again at b1 in a new session, so an id alone could finish another session's job.
 */
type BgRoute = (job: BgJob, status: TerminalStatus, exitCode?: number) => void;
interface BgReloadSlot {
	parked: boolean;
	jobs: BgJob[];
	seq: number;
	route: BgRoute | undefined;
	early: Array<{ job: BgJob; status: TerminalStatus; exitCode?: number }>;
}
const RELOAD_SLOT_KEY = Symbol.for("xiegent.bg.reload.v1");
/** Finishes kept while parked: at most one per possible job plus slack; more are dropped (their jobs are gone). */
const EARLY_MAX = MAX_RUNNING * 4;

function reloadSlot(): BgReloadSlot {
	const g = globalThis as unknown as Record<symbol, unknown>;
	const cur = g[RELOAD_SLOT_KEY] as Partial<BgReloadSlot> | undefined;
	if (cur && typeof cur === "object" && typeof cur.parked === "boolean" && Array.isArray(cur.jobs) && Array.isArray(cur.early) && typeof cur.seq === "number") {
		return cur as BgReloadSlot;
	}
	// Missing or damaged (another version, a test): heal in place with an empty slot.
	const fresh: BgReloadSlot = { parked: false, jobs: [], seq: 0, route: undefined, early: [] };
	g[RELOAD_SLOT_KEY] = fresh;
	return fresh;
}

/** A finish from a copy that handed its jobs off: to the live copy, or queued while the jobs are parked. */
function forwardFinish(job: BgJob, status: TerminalStatus, exitCode?: number): void {
	const slot = reloadSlot();
	const route = slot.route;
	if (!slot.parked && route) {
		try {
			route(job, status, exitCode);
		} catch {
			// A failed notification must not break the old copy's exit handler.
		}
		return;
	}
	if (slot.early.length < EARLY_MAX) slot.early.push({ job, status, ...(exitCode === undefined ? {} : { exitCode }) });
}

export default function xiegentBg(pi: ExtensionAPI): void {
	if (taskDepth() !== 0) return;
	const jobs = createJobRegistry();
	/** Set by a /reload shutdown: this copy's jobs now belong to the reloaded copy; its finishes are forwarded. */
	let handedOff = false;
	registerWakeSource("bg", () => jobs.running().length);
	registerBgSnapshot(() => jobs.running().map((j) => ({ id: j.id, label: j.label, status: j.status as "starting" | "running" })));
	// A session_shutdown may arrive while bg_run is still awaiting the spawn: the job must not
	// survive it, and must not notify either. Both the flag and the finished check on resolution
	// cover it (a shutdown marks every starting job).
	let shuttingDown = false;
	/** The lead session's cwd, kept from session_start: the key the stopped-job records are filed under. */
	let sessionCwd: string | undefined;

	// ---- status lines below the editor: one line per live bg job
	let ui: BgWidgetUi | undefined;
	const live = new Set<BgJob>();
	let tuiRef: { requestRender(): void } | undefined;
	let ticker: NodeJS.Timeout | undefined;
	const visibleJobs = () => {
		const now = Date.now();
		for (const j of live) if (j.status !== "starting" && j.status !== "running" && now - (j.endedAt ?? 0) >= RECENT_MS) live.delete(j);
		return [...live];
	};
	const stopTicker = () => {
		if (ticker) clearInterval(ticker);
		ticker = undefined;
		tuiRef = undefined;
		try {
			ui?.setWidget(WIDGET_KEY, undefined);
		} catch {}
	};
	const refreshWidget = () => {
		try {
			tuiRef?.requestRender();
		} catch {}
	};
	const track = (job: BgJob) => {
		live.add(job);
		if (!ui) return;
		if (ticker) {
			refreshWidget();
			return;
		}
		try {
			ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					tuiRef = tui;
					const fg: Fg = (color, text) => theme.fg(color, text);
					return {
						render: (width: number) => {
							const frame = Math.floor(Date.now() / 200);
							return visibleJobs().map((j) => truncateToWidth(statusLine(j, fg, frame), width));
						},
						invalidate: () => {},
					};
				},
				{ placement: "belowEditor" },
			);
		} catch {
			return;
		}
		ticker = setInterval(() => {
			if (visibleJobs().length === 0) stopTicker();
			else refreshWidget();
		}, 200);
		ticker.unref?.();
	};
	const discard = (job: BgJob) => {
		jobs.discard(job.id);
		live.delete(job);
		if (visibleJobs().length === 0) stopTicker();
		else refreshWidget();
	};

	const notify = (job: BgJob): void => {
		const tail = redactText(tailLog(job.logPath));
		const lines = [
			`<bg-completion id="${job.id}" status="${statusText(job)}">`,
			`${job.label} — ${statusText(job)}, ${elapsedText(job)}`,
			`log: ${job.logPath}`,
			// Mask the whole command before the cut, so no part of a secret is left to show.
			`command: ${cutCodePoints(redactText(job.command), COMMAND_MAX)}`,
			tail ? `\nlast 30 lines:\n${tail}` : "\n(no output)",
			"</bg-completion>",
		];
		try {
			void pi.sendMessage(
				{ customType: "xiegent-bg:completion", content: lines.join("\n"), display: true },
				{ triggerTurn: true },
			);
			// The headless hold compares this count only between a run's last turn_end and its agent_end, while pi steers
			// into that run. A note taken while idle or settling starts or defers a run whose first turn_end reads it again.
			noteWakeQueued();
		} catch {
			// A failed notification must not break the session.
		}
	};

	/**
	 * running -> terminal, once; the winner notifies. A timeout or bg_stop kills the tree before it calls this; an exit
	 * leaves alone what the job started in the background on purpose.
	 */
	const finish = (id: string, status: TerminalStatus, exitCode?: number): BgJob | undefined => {
		if (handedOff) {
			const handed = jobs.get(id);
			if (handed) forwardFinish(handed, status, exitCode);
			return undefined;
		}
		const job = jobs.finish(id, status, Date.now(), exitCode);
		if (!job) return undefined;
		refreshWidget();
		notify(job);
		if (job.status === "exit" && job.exitCode === 0) {
			try {
				getGitLifecycleState().onBgJobSucceeded?.(job.command);
			} catch {}
		}
		return job;
	};

	/**
	 * session_start: this copy becomes the completion route and takes over the jobs a /reload parked (same
	 * objects, ids continue). If the start is not that reload, the parked jobs end the way a shutdown ends
	 * them: killed and recorded for the stopped notice below.
	 */
	/** Finishes forwarded by older copies: only for a job this copy actually holds (the same object). */
	const route: BgRoute = (job, status, exitCode) => {
		if (jobs.get(job.id) !== job) return;
		finish(job.id, status, exitCode);
	};
	const adoptParked = (isReload: boolean): void => {
		const slot = reloadSlot();
		const parked = slot.parked ? slot.jobs : [];
		const early = slot.parked ? slot.early : [];
		const seq = slot.parked ? slot.seq : 0;
		slot.parked = false;
		slot.jobs = [];
		slot.early = [];
		slot.route = route;
		if (parked.length === 0 && early.length === 0) return;
		if (isReload) {
			jobs.adopt(parked, seq);
			for (const job of jobs.running()) track(job);
			for (const e of early) route(e.job, e.status, e.exitCode);
			return;
		}
		const now = Date.now();
		const killed: BgJob[] = [];
		for (const job of parked) {
			if (job.status !== "starting" && job.status !== "running") continue;
			if (job.pid !== undefined) killTree(job.pid, job.pidFile);
			job.status = "stopped";
			job.endedAt = now;
			killed.push(job);
		}
		recordStoppedJobs(killed, sessionCwd, "reload", now);
	};

	pi.on("session_start", (event, ctx) => {
		ui = ctx?.hasUI && ctx.mode === "tui" ? ctx.ui : undefined;
		stopTicker();
		live.clear();
		sessionCwd = typeof ctx?.cwd === "string" && ctx.cwd !== "" ? ctx.cwd : undefined;
		try {
			adoptParked((event as { reason?: unknown } | undefined)?.reason === "reload");
		} catch {
			// The handoff must never break session start.
		}
		// Jobs the previous session's shutdown (or this session's /reload) killed: tell the user and the agent once (UI sessions only, R8).
		if (sessionCwd === undefined || ctx?.hasUI !== true) return;
		const notice = takeStoppedNotice(sessionCwd);
		if (!notice) return;
		try {
			ctx.ui?.notify?.(notice.user, "warning");
		} catch {}
		try {
			void Promise.resolve(
				pi.sendMessage({ customType: STOPPED_CUSTOM_TYPE, content: notice.agent, display: false }, { triggerTurn: false }),
			).catch(() => {});
		} catch {}
	});

	pi.registerTool({
		name: "bg_run",
		label: "Background run",
		description: [
			"Start a shell command in the background and return {id, log} at once. Output goes to the log file.",
			`You are notified once when it ends (exit, timeout or stop): ${NO_POLLING}`,
			`At most ${MAX_RUNNING} jobs at once. timeout_sec defaults to ${DEFAULT_TIMEOUT_SEC} and is capped at ${MAX_TIMEOUT_SEC}; a job that runs past it is killed and reported as timeout. Use bg_stop to end one early.`,
		].join("\n"),
		parameters: Type.Object({
			command: Type.String({ minLength: 1, description: "Shell command line, run with bash -c." }),
			label: Type.String({ minLength: 1, description: "Short human name shown in the completion notice." }),
			timeout_sec: Type.Optional(Type.Number({ description: `Hard limit in seconds (default ${DEFAULT_TIMEOUT_SEC}, max ${MAX_TIMEOUT_SEC}).` })),
			cwd: Type.Optional(Type.String({ description: "Working directory (default: the current project directory)." })),
		}),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!ui && ctx?.hasUI && ctx.mode === "tui") ui = ctx.ui;
			// Same conversion the guards use (shared/shell-call.ts), so they judge what actually runs.
			const { command, cwd } = bgRunShellCall(params, ctx?.cwd);
			// Mask the FULL string before any slice: cutting first can split a secret so the
			// remainder no longer matches a redact pattern and leaks (e.g. into the widget).
			const rawLabel = String(params.label ?? "").trim();
			const label = rawLabel ? redactText(rawLabel) : redactText(command).slice(0, 60);
			const requested = typeof params.timeout_sec === "number" && Number.isFinite(params.timeout_sec) ? params.timeout_sec : DEFAULT_TIMEOUT_SEC;
			const timeoutSec = Math.min(Math.max(1, Math.round(requested)), MAX_TIMEOUT_SEC);
			const clamped = timeoutSec !== requested;
			if (shuttingDown) throw new Error("the session is shutting down; no background job was started.");
			if (command.trim() === "") throw new Error("command is empty; nothing was started.");
			if (jobs.running().length >= MAX_RUNNING) {
				throw new Error(`${MAX_RUNNING} background jobs are already running (${jobs.running().map((j) => j.id).join(", ")}). Use bg_stop to end one first.`);
			}
			let st;
			try {
				st = fs.statSync(cwd);
			} catch {
				throw new Error(`cwd does not exist: ${cwd}. The job was not started.`);
			}
			if (!st.isDirectory()) throw new Error(`cwd is not a directory: ${cwd}. The job was not started.`);

			const dir = logDir();
			fs.mkdirSync(dir, { recursive: true });
			const job = jobs.start(
				{ label, command, cwd, timeoutSec },
				(id) => path.join(dir, `${id}-${Date.now()}.log`),
			);
			track(job);
			const timer = setTimeout(() => {
				if (job.pid !== undefined) killTree(job.pid, job.pidFile);
				finish(job.id, "timeout");
			}, timeoutSec * 1000);
			timer.unref?.();

			try {
				const { pid, pidFile } = await spawnLoggedJob({ command, cwd, logPath: job.logPath }, (code) => {
					clearTimeout(timer);
					finish(job.id, "exit", code ?? undefined);
				});
				job.pid = pid;
				job.pidFile = pidFile;
				// The session ended while the spawn was in flight: kill it and stay silent. The result
				// still reports the root pid, so a caller can prove the process is gone.
				if (shuttingDown || job.status !== "starting") {
					clearTimeout(timer);
					killTree(pid, pidFile);
					discard(job);
					return {
						content: [{ type: "text" as const, text: `${job.id} (${label}) was killed: the session shut down while it was starting.` }],
						details: { id: job.id, log: job.logPath, pid, status: "stopped" as const },
						isError: true,
					};
				}
				jobs.markRunning(job.id);
				refreshWidget();
			} catch (err) {
				clearTimeout(timer);
				discard(job);
				// Handed off mid-spawn: the reloaded copy holds this job as starting; end it there too.
				if (handedOff) forwardFinish(job, "spawn-error");
				throw new Error(`could not start bash: ${err instanceof Error ? err.message : String(err)}. The job was not started.`);
			}

			const note = clamped ? ` (timeout_sec ${requested} is over the ${MAX_TIMEOUT_SEC}s cap, so it was reduced to ${timeoutSec})` : "";
			return {
				content: [
					{
						type: "text" as const,
						text: `Started ${job.id} (${label}) in ${cwd}, timeout ${timeoutSec}s${note}.\nlog: ${job.logPath}\n${NO_POLLING}`,
					},
				],
				details: { id: job.id, log: job.logPath, pid: job.pid, timeoutSec },
			};
		},
	});

	pi.registerTool({
		name: "bg_stop",
		label: "Background stop",
		description: "Stop a running background job and its whole process tree. The job reports status stopped (one notice, no separate exit notice).",
		parameters: Type.Object({ id: Type.String({ description: "Job id from bg_run, e.g. b1." }) }),

		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!ui && ctx?.hasUI && ctx.mode === "tui") ui = ctx.ui;
			const id = String(params.id ?? "");
			const job = jobs.get(id);
			if (!job) throw new Error(`No background job ${id}.`);
			if (job.status !== "starting" && job.status !== "running") return { content: [{ type: "text" as const, text: `${id} already ended (${statusText(job)}, ${elapsedText(job)}).` }], details: { id, status: job.status } };
			if (job.pid !== undefined) killTree(job.pid, job.pidFile);
			finish(id, "stopped");
			return { content: [{ type: "text" as const, text: `Stopped ${id} (${job.label}). The stopped notice is on its way.` }], details: { id, status: "stopped" } };
		},
	});

	pi.on("session_shutdown", (event, ctx) => {
		// A copy that handed its jobs off owns nothing any more: a late shutdown must not kill the reloaded copy's jobs.
		if (handedOff) return;
		const reason = typeof (event as { reason?: unknown } | undefined)?.reason === "string" ? String((event as { reason: string }).reason) : "";
		if (reason === "reload" && !shuttingDown) {
			// Keep the jobs running: park them with the id sequence for the reloaded copy (adopted at its session_start).
			handedOff = true;
			const slot = reloadSlot();
			const parked = new Set<BgJob>(slot.parked ? slot.jobs : []);
			for (const job of jobs.running()) parked.add(job);
			slot.jobs = [...parked];
			slot.seq = Math.max(slot.parked ? slot.seq : 0, jobs.lastSeq());
			if (!slot.parked) slot.early = [];
			slot.parked = true;
			slot.route = undefined;
			live.clear();
			stopTicker();
			return;
		}
		shuttingDown = true;
		const killed: BgJob[] = [];
		for (const job of jobs.running()) {
			// A starting job has no pid yet: finishing it here makes its awaited spawn kill itself.
			if (job.pid !== undefined) killTree(job.pid, job.pidFile);
			jobs.finish(job.id, "stopped");
			killed.push(job);
		}
		// No completion notice goes out for these: leave them for the next session_start (same cwd).
		recordStoppedJobs(killed, sessionCwd ?? (typeof ctx?.cwd === "string" ? ctx.cwd : undefined), reason, Date.now());
		// This session is over: nothing is parked and no copy is the route until the next session_start.
		const slot = reloadSlot();
		slot.parked = false;
		slot.jobs = [];
		slot.early = [];
		slot.seq = 0;
		if (slot.route === route) slot.route = undefined;
		live.clear();
		stopTicker();
	});
}
