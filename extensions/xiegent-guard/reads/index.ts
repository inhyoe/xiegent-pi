/**
 * Xiegent reads: blocks edit/write until the files the agent must read have been
 * read in full with the read tool.
 *
 * Two sources of required files:
 * - PI_TASK_MUST_READ (JSON array of absolute paths) applies to every edit/write
 *   in that process.
 * - <cwd>/.pi/required-reads.json ({ rules: [{ paths: [globs], read: [paths] }] })
 *   applies to edits of files matching the globs, in any process.
 * In child processes, a read spanning more than READ_SIZE_MAX_LINES lines is blocked too.
 * Source edits through bash are blocked in children whose role does not edit freely (see bashWriteGuarded).
 * `XIEGENT_READS=off` disables it. Handlers never throw (fail-open).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ENV_KEY, decodeApproval, loadConfig as loadDesignGate } from "../design-gate/gate.ts";
import { windowsShellCommands } from "../guardrails/gate.ts";
import { bashWriteViolation } from "./bash-guard.ts";
import { hintForFailedEditFile } from "./edit-hint.ts";
import { ReadCoverage, expandBraces, formatBlockReason, missingReads, readRange, requiredByConfig } from "../../shared/reads.ts";
import { isOff } from "../../shared/flags.ts";
import { isUnreachableNetworkPath } from "../../shared/network.ts";
import { piToolTarget } from "../../shared/pi-path.ts";
import { asShellToolCall } from "../../shared/shell-call.ts";
import { isChild, readTaskEnv } from "../../shared/task-env.ts";
import type { ReadsConfig } from "../../shared/reads.ts";

/** One coverage map per process. */
const coverage = new ReadCoverage();

/** The child roles that edit source files as their job: the bash source-edit guard skips them. */
const BASH_WRITE_ROLES = new Set(["backend", "frontend", "devops"]);

/**
 * Whether bash source edits are judged in this process: in every child except BASH_WRITE_ROLES (a missing
 * or unknown PI_TASK_ROLE stays guarded), never in the lead. A design-gate project waiting for the user's
 * approval keeps the guard for everyone: the design gate itself judges only edit/write. `cwds` are the session
 * folder and the command's own, which the model picks for bg_run, so either one's gate counts.
 */
function bashWriteGuarded(cwds: string[]): boolean {
	if (isChild() && !BASH_WRITE_ROLES.has(process.env.PI_TASK_ROLE ?? "")) return true;
	if (isOff("XIEGENT_DESIGN_GATE")) return false;
	return cwds.some((cwd) => loadDesignGate(cwd) !== undefined) && decodeApproval(process.env[ENV_KEY], Date.now()) === undefined;
}

/** Max lines a child may read in one read call. Pre-measurement estimate; tune from usage data. */
const READ_SIZE_MAX_LINES = 300;

/** Extensions the read tool handles as binary (images/PDF), exempt from the read-size gate. */
const NON_TEXT_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "pdf"]);

/** Files this process successfully edited or wrote, keyed by comparablePath. */
const editedFiles = new Set<string>();

/** Path key for exemption comparison: case-insensitive on win32/darwin, like their default filesystems. */
function comparablePath(abs: string): string {
	return process.platform === "win32" || process.platform === "darwin" ? abs.toLowerCase() : abs;
}

/** Line counts by absolute path, re-read only when the file's mtime changes. */
const lineCache = new Map<string, { mtimeMs: number; total: number }>();

function countLines(bytes: Buffer): number {
	// LF is a single byte in UTF-8; the previous UTF-8 split counted the same LF boundaries,
	// including CRLF rows and one last unterminated nonempty line.
	let total = bytes.length > 0 && bytes[bytes.length - 1] !== 0x0a ? 1 : 0;
	for (let i = 0; i < bytes.length; i++) if (bytes[i] === 0x0a) total += 1;
	return total;
}

function totalLines(abs: string): number | undefined {
	if (isUnreachableNetworkPath(abs)) return undefined;
	let mtimeMs: number;
	try {
		const st = fs.statSync(abs);
		if (!st.isFile()) return undefined;
		mtimeMs = st.mtimeMs;
	} catch {
		return undefined;
	}
	const hit = lineCache.get(abs);
	if (hit && hit.mtimeMs === mtimeMs) return hit.total;
	let total: number;
	try {
		total = countLines(fs.readFileSync(abs));
	} catch {
		return undefined;
	}
	lineCache.set(abs, { mtimeMs, total });
	return total;
}

/** Project config by config path, re-read only when the file's mtime changes. */
const configCache = new Map<string, { mtimeMs: number; config: ReadsConfig | undefined }>();

function loadConfig(cwd: string): ReadsConfig | undefined {
	const cfgPath = path.join(cwd, ".pi", "required-reads.json");
	let mtimeMs: number;
	try {
		mtimeMs = fs.statSync(cfgPath).mtimeMs;
	} catch {
		configCache.delete(cfgPath);
		return undefined;
	}
	const hit = configCache.get(cfgPath);
	if (hit && hit.mtimeMs === mtimeMs) return hit.config;
	let config: ReadsConfig | undefined;
	try {
		config = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as ReadsConfig;
	} catch {
		config = undefined;
	}
	configCache.set(cfgPath, { mtimeMs, config });
	return config;
}

function expandHome(p: string): string {
	if (p === "~") return os.homedir();
	if (p.startsWith("~/") || p.startsWith("~\\")) return path.join(os.homedir(), p.slice(2));
	return p;
}

/** Whether the read-size gate must not block this file: task files/must-reads, every config rule's reads, or a file this process already edited/wrote. */
function readSizeExempt(abs: string, cwd: string): boolean {
	const key = comparablePath(abs);
	if (editedFiles.has(key)) return true;
	const exempt = new Set<string>();
	try {
		const env = readTaskEnv(process.env);
		for (const s of [...env.mustRead, ...env.files]) exempt.add(comparablePath(path.resolve(cwd, expandHome(s))));
	} catch {
		// Other exemption sources are still checked below.
	}
	try {
		const rules: unknown = (loadConfig(cwd) as ReadsConfig | undefined)?.rules;
		if (Array.isArray(rules)) {
			for (const rule of rules) {
				const reads: unknown = (rule as { read?: unknown } | null)?.read;
				if (!Array.isArray(reads)) continue;
				for (const item of reads) {
					if (typeof item !== "string") continue;
					for (const e of expandBraces(item)) exempt.add(comparablePath(path.resolve(cwd, expandHome(e))));
				}
			}
		}
	} catch {
		// Fail open on config errors via the caller's handler try/catch.
	}
	return exempt.has(key);
}

function envReads(): string[] {
	try {
		return readTaskEnv(process.env).mustRead;
	} catch {
		return [];
	}
}

/** How a required file is shown to the agent: relative to cwd when inside it, ~-shortened under home, absolute otherwise. */
function displayPath(abs: string, cwd: string, home: string): string {
	try {
		const r = path.relative(cwd, abs);
		if (r !== "" && !r.startsWith("..") && !path.isAbsolute(r)) return r;
		if (abs === home) return "~";
		if (abs.startsWith(home + path.sep)) return `~${abs.slice(home.length)}`;
		return abs;
	} catch {
		return abs;
	}
}

const MUST_READ_GUIDELINE =
	"Must-read files: before your first edit or write, read each file below in full with the read tool. Start without offset or limit; if the output is cut, continue with offset until the end. These files are exempt from the 300-line read limit, and edits stay blocked until every one is read in full.";

/** The must-read guideline for this process, or undefined when PI_TASK_MUST_READ lists nothing. Byte-identical on every call for the same env and cwd. */
function mustReadGuideline(cwd: string): string | undefined {
	const reads = envReads();
	if (reads.length === 0) return undefined;
	const home = os.homedir();
	const lines = [MUST_READ_GUIDELINE];
	for (const s of reads) {
		const abs = path.resolve(cwd, expandHome(s));
		lines.push(`- ${displayPath(abs, cwd, home).replace(/\r\n|[\r\n]/g, " ")}`);
	}
	return lines.join("\n");
}

const off = (): boolean => isOff("XIEGENT_READS");

export default function xiegentReads(pi: ExtensionAPI): void {
	pi.on("before_agent_start", (event: any, ctx: any) => {
		try {
			if (off()) return undefined;
			const guidelines = event?.systemPromptOptions?.promptGuidelines;
			if (!Array.isArray(guidelines)) return undefined;
			const cwd: string = ctx?.cwd ?? process.cwd();
			const guideline = mustReadGuideline(cwd);
			if (!guideline) return undefined;
			if (!guidelines.includes(guideline)) guidelines.push(guideline);
			return undefined;
		} catch {
			return undefined;
		}
	});

	pi.on("tool_result", (event: any, ctx: any) => {
		try {
			if (off() || isOff("XIEGENT_EDIT_HINT")) return undefined;
			if (event?.toolName !== "edit" || !event?.isError) return undefined;
			const p = event?.input?.path;
			if (typeof p !== "string" || p === "") return undefined;
			const cwd = ctx?.cwd ?? process.cwd();
			const hint = hintForFailedEditFile(event, piToolTarget(event.toolName, p, cwd));
			if (!hint) return undefined;
			const content = Array.isArray(event?.content) ? event.content : [];
			return { content: [...content, { type: "text" as const, text: hint }] };
		} catch {
			return undefined;
		}
	});

	pi.on("tool_result", (event: any, ctx: any) => {
		try {
			if (off()) return undefined;
			if (event?.isError) return undefined;
			if (event?.toolName === "edit" || event?.toolName === "write") {
				const p = event?.input?.path;
				if (typeof p === "string" && p !== "") {
					const cwd = ctx?.cwd ?? process.cwd();
					editedFiles.add(comparablePath(piToolTarget(event.toolName, p, cwd)));
				}
				return undefined;
			}
			if (event?.toolName !== "read") return undefined;
			const p = event?.input?.path;
			if (typeof p !== "string" || p === "") return undefined;
			const cwd = ctx?.cwd ?? process.cwd();
			const abs = piToolTarget(event.toolName, p, cwd);
			const total = totalLines(abs);
			if (total === undefined) return undefined;
			const [from, to] = readRange(event.input ?? {}, total);
			// pi cuts a read at 2,000 lines or 50 KB and reports how many lines it showed; only
			// those count as read.
			const truncation = event?.details?.truncation;
			const shown = truncation?.truncated === true ? Number(truncation.outputLines) : Number.NaN;
			coverage.mark(abs, from, Number.isSafeInteger(shown) ? Math.min(to, from + shown - 1) : to);
			return undefined;
		} catch {
			return undefined;
		}
	});

	pi.on("tool_call", (event: any, ctx: any) => {
		try {
			const call = asShellToolCall(event?.toolName, event?.input, ctx?.cwd);
			if (call.toolName === "bash") {
				try {
					if (off()) return undefined;
					if (isOff("XIEGENT_BASH_WRITE_GUARD")) return undefined;
					const cwd = ctx?.cwd ?? process.cwd();
					if (!bashWriteGuarded([cwd, call.cwd ?? cwd])) return undefined;
					const command = String((call.input as { command?: unknown } | null)?.command ?? "");
					for (const one of [command, ...windowsShellCommands(command, call.cwd ?? cwd)]) {
						const reason = bashWriteViolation(one);
						if (typeof reason === "string" && reason !== "") return { block: true, reason };
					}
				} catch {
					// Fail open: never block on guard errors.
				}
				return undefined;
			}
			if (off()) return undefined;
			if (event?.toolName === "read") {
				if (!isChild()) return undefined;
				const p = event?.input?.path;
				if (typeof p !== "string" || p === "") return undefined;
				const { limit, offset } = event.input ?? {};
				// A valid explicit bound already proves that readRange cannot exceed the cap. The
				// successful tool_result still records actual coverage using the current file's size.
				if (Number.isInteger(limit) && limit >= 1 && limit <= READ_SIZE_MAX_LINES &&
					(offset === undefined || (Number.isSafeInteger(offset) && offset >= 1 && offset <= Number.MAX_SAFE_INTEGER - READ_SIZE_MAX_LINES))) return undefined;
				const cwd: string = ctx?.cwd ?? process.cwd();
				const abs = piToolTarget(event.toolName, p, cwd);
				if (NON_TEXT_EXTS.has(path.extname(abs).slice(1).toLowerCase())) return undefined;
				const total = totalLines(abs);
				if (total === undefined || total <= READ_SIZE_MAX_LINES) return undefined;
				const [from, to] = readRange(event.input ?? {}, total);
				if (to - from + 1 <= READ_SIZE_MAX_LINES) return undefined;
				if (readSizeExempt(abs, cwd)) return undefined;
				return {
					block: true,
					reason: `This file has ${total} lines. Find the lines you need with grep -n first, then read only that range with offset and limit (at most ${READ_SIZE_MAX_LINES} lines per call).`,
				};
			}
			if (event?.toolName !== "edit" && event?.toolName !== "write") return undefined;
			const p = event?.input?.path;
			if (typeof p !== "string" || p === "") return undefined;
			const cwd: string = ctx?.cwd ?? process.cwd();
			const home = os.homedir();
			const absTarget = piToolTarget(event.toolName, p, cwd);
			const rel = path.relative(cwd, absTarget).split(path.sep).join("/");

			let envAbs: string[] = [];
			try {
				envAbs = envReads().map((s) => path.resolve(cwd, expandHome(s)));
			} catch {
				envAbs = [];
			}

			let cfgReads: string[] = [];
			try {
				const config = loadConfig(cwd);
				if (config) {
					const r = requiredByConfig(config, rel, { cwd, home });
					if (r && Array.isArray(r.read)) cfgReads = r.read;
				}
			} catch {
				cfgReads = [];
			}

			const seen = new Set<string>();
			const required: string[] = [];
			for (const a of [...envAbs, ...cfgReads]) {
				if (seen.has(a)) continue;
				seen.add(a);
				required.push(a);
			}

			const existing = required.filter((a) => {
				try {
					return fs.existsSync(a);
				} catch {
					return false;
				}
			});
			if (existing.length === 0) return undefined;

			const totals = new Map<string, number>();
			for (const a of existing) {
				const t = totalLines(a);
				if (t !== undefined) totals.set(a, t);
			}
			if (totals.size === 0) return undefined;

			const list = [...totals.keys()];
			const missing = missingReads(list, coverage, (a) => totals.get(a) ?? 0);
			if (!missing || missing.length === 0) return undefined;

			const display = (abs: string): string => displayPath(abs, cwd, home);
			return { block: true, reason: formatBlockReason(missing, display) };
		} catch {
			return undefined;
		}
	});
}
