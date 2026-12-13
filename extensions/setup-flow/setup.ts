/**
 * Interactive `/xiegent-setup` flow (R7):
 *   1. Diagnostics (`skills/xiegent-setup/check.mjs --json`)
 *   2. Private repo check / clone (`gh repo clone` or `git clone`) + overlay apply
 *   3. Login guide (`/login`, `/login openai-codex`) + R5/R6 model recommendation or deferred resume
 *   4. R2 optional skills & Telegram bundle checklist (once per setup run)
 *
 * External commands run through an injectable runner using argument arrays,
 * fixed cwd, `shell: false`, and `windowsHide: true`.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveExecutionMode } from "../shared/orca-worker.ts";
import { existingOverlayDir, resolvePrivateDir } from "../shared/portable-env.ts";
import { taskDepth } from "../shared/task-env.ts";
import {
	runOptionalChecklist,
	type OptionalChecklistContext,
	type OptionalChecklistUiLike,
	type RunOptionalChecklistOptions,
	type RunOptionalChecklistOutcome,
} from "./optional.ts";

export const SETUP_COMMAND = "xiegent-setup" as const;
export const SKILL_SETUP_COMMAND_TEXT = "/skill:xiegent-setup" as const;

export const PRIVATE_REPO_CONFIRM_TITLE = "비공개 저장소가 있나요?" as const;
export const LOGIN_CHOICE_NOW = "현재 로그인으로 추천 보기" as const;
export const LOGIN_CHOICE_AFTER = "로그인 후 계속" as const;

const MSG_SETUP_NO_ARGS = "/xiegent-setup은 인자를 받지 않습니다." as const;
const MSG_DIAG_ERROR =
	"설치 진단을 실행할 수 없습니다. 상태를 확인한 뒤 /xiegent-setup을 다시 실행하세요." as const;
const MSG_PRIVATE_CONFIRM_BODY =
	"비공개 저장소가 있으면 GitHub 계정/저장소를 입력해 복제하고 overlay를 적용합니다." as const;
const MSG_PRIVATE_INPUT_TITLE = "GitHub 비공개 저장소 (계정/저장소)" as const;
const MSG_PRIVATE_INPUT_PLACEHOLDER = "owner/repo" as const;
const MSG_PRIVATE_INVALID_INPUT =
	"유효하지 않은 저장소 형식입니다. GitHub 계정/저장소 형식으로 입력해야 합니다. 비공개 저장소 단계를 건너뜁니다." as const;
const MSG_PRIVATE_RELATIVE_DIR =
	"비공개 저장소 경로가 절대 경로가 아니어서 비공개 저장소 단계를 건너뜁니다." as const;
const MSG_PRIVATE_NON_DIR =
	"기존 메모리 경로가 일반 디렉터리가 아니어서 복제·덮어쓰기 없이 건너뜁니다." as const;
const MSG_PRIVATE_INSPECT_ERR =
	"기존 메모리 경로를 확인할 수 없어 비공개 저장소 단계를 건너뜁니다." as const;
const MSG_PRIVATE_RACE_EXISTS =
	"복제 대상 경로가 이미 존재하여 덮어쓰지 않고 건너뜁니다." as const;
const MSG_PRIVATE_GH_LOGIN =
	"gh 로그인이 필요합니다. gh auth login 후 /xiegent-setup을 다시 실행하세요." as const;
const MSG_PRIVATE_CLONE_FAILED =
	"비공개 저장소 복제에 실패했습니다. gh auth login 상태와 접근 권한을 확인한 뒤 /xiegent-setup을 다시 실행하세요." as const;
const MSG_PRIVATE_APPLY_FAILED =
	"비공개 overlay 적용에 실패했습니다. 상태를 확인한 뒤 /xiegent-setup을 다시 실행하세요." as const;
const MSG_PRIVATE_CLONED_APPLIED = "비공개 저장소 복제 및 overlay 적용을 마쳤습니다." as const;
const MSG_LOGIN_GUIDE =
	"역할별 모델 추천을 위해 /login(Codex는 /login openai-codex)으로 로그인할 수 있습니다." as const;
const MSG_LOGIN_SELECT_TITLE =
	"로그인 안내 후 모델 추천 (/login, Codex는 /login openai-codex)" as const;
const MSG_LOGIN_DEFERRED =
	"로그인(/login, Codex는 /login openai-codex) 후 /xiegent-recommend-models를 직접 실행하세요." as const;

const DEFAULT_INSTALL_ROOT = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"..",
);

const DEFAULT_EXEC_TIMEOUT_MS = 60_000;
const OWNER_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const REPO_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

const STATUS_MARKS: Record<string, string> = {
	pass: "PASS",
	warn: "WARN",
	fail: "FAIL",
	info: "INFO",
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

export interface SetupProcessRequest {
	file: string;
	args: string[];
	cwd: string;
	env?: NodeJS.ProcessEnv;
	windowsHide: true;
	shell: false;
	timeoutMs?: number;
}

export interface SetupProcessResult {
	ok: boolean;
	exitCode: number | null;
	stdout: string;
	stderr: string;
	errorCode?: string;
}

export type SetupCommandRunner = (
	req: SetupProcessRequest,
) => Promise<SetupProcessResult> | SetupProcessResult;

export interface SetupFsOps {
	lstatSync?: typeof fs.lstatSync;
	mkdirSync?: typeof fs.mkdirSync;
}

export interface SetupUiLike extends OptionalChecklistUiLike {
	notify?: (message: string, level?: "info" | "warning" | "error") => void;
	confirm?: (title: string, message: string) => Promise<boolean> | boolean;
	input?: (title: string, placeholder?: string) => Promise<string | undefined> | string | undefined;
	select?: (title: string, options: string[]) => Promise<string | undefined> | string | undefined;
}

export interface SetupCommandContext extends OptionalChecklistContext {
	hasUI?: boolean;
	mode?: string;
	ui?: SetupUiLike;
	waitForIdle?: () => Promise<void>;
	reload?: () => Promise<void>;
}

export interface SetupInputEvent {
	text?: string;
	source?: string;
}

export type SetupInputResult = { action: "handled" } | { action: "continue" };

export interface SetupResumeState {
	pendingOptional: boolean;
}

export function createSetupResumeState(): SetupResumeState {
	return { pendingOptional: false };
}

export interface DiagnosticCheckItem {
	id: string;
	status: "pass" | "warn" | "fail" | "info";
	label: string;
	detail?: string;
	fix?: string;
}

export type DiagnosticsStepOutcome =
	| {
			ok: true;
			status: "passed";
			checks: DiagnosticCheckItem[];
			summaryText: string;
	  }
	| {
			ok: false;
			status: "diagnostics-failed" | "diagnostics-error";
			checks?: DiagnosticCheckItem[];
			summaryText?: string;
	  };

export type PrivateRepoStepStatus =
	| "existing-dir"
	| "existing-non-directory"
	| "inspect-error"
	| "skipped-invalid-private-dir"
	| "skipped-no"
	| "skipped-cancel"
	| "skipped-invalid-input"
	| "skipped-gh-not-logged-in"
	| "skipped-race-exists"
	| "clone-failed"
	| "apply-failed"
	| "cloned-and-applied";

export interface PrivateRepoStepOutcome {
	ok: true;
	status: PrivateRepoStepStatus;
	origin?: string;
	hasOverlay?: boolean;
	method?: "gh" | "git";
}

export interface LoginRecommendStepOutcome {
	status: "recommended" | "deferred-for-login";
	recommendation?: unknown;
}

export type SetupFlowStatus =
	| "completed"
	| "awaiting-login-resume"
	| "diagnostics-failed"
	| "diagnostics-error"
	| "non-interactive"
	| "child-session"
	| "invalid-args";

export interface SetupFlowOutcome {
	ok: boolean;
	status: SetupFlowStatus;
	diagnostics?: DiagnosticsStepOutcome;
	privateRepo?: PrivateRepoStepOutcome;
	loginRecommend?: LoginRecommendStepOutcome;
	optional?: RunOptionalChecklistOutcome;
}

export interface SetupFlowOptions {
	installRoot?: string;
	agentDir?: string;
	settingsPath?: string;
	homedir?: string;
	env?: NodeJS.ProcessEnv;
	nodeBin?: string;
	commandRunner?: SetupCommandRunner;
	fsOps?: SetupFsOps;
	resumeState?: SetupResumeState;
	runRecommendation?: (ctx: SetupCommandContext) => Promise<unknown> | unknown;
	runOptional?: (
		ctx: OptionalChecklistContext,
		opts: RunOptionalChecklistOptions,
	) => Promise<RunOptionalChecklistOutcome>;
	optionalOptions?: RunOptionalChecklistOptions;
}

/**
 * Default external command runner: argument array only, fixed cwd, no shell,
 * `windowsHide: true` on Windows.
 */
export function defaultSetupCommandRunner(req: SetupProcessRequest): Promise<SetupProcessResult> {
	return new Promise((resolve) => {
		execFile(
			req.file,
			req.args,
			{
				cwd: req.cwd,
				env: req.env,
				windowsHide: true,
				shell: false,
				timeout: req.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
				maxBuffer: 4 * 1024 * 1024,
				encoding: "utf8",
			},
			(err, stdout, stderr) => {
				const out = typeof stdout === "string" ? stdout : "";
				const errText = typeof stderr === "string" ? stderr : "";
				if (!err) {
					resolve({ ok: true, exitCode: 0, stdout: out, stderr: errText });
					return;
				}
				const errObj = err as NodeJS.ErrnoException & { code?: string | number };
				const exitCode = typeof errObj.code === "number" ? errObj.code : null;
				const errorCode = typeof errObj.code === "string" ? errObj.code : undefined;
				resolve({
					ok: false,
					exitCode,
					stdout: out,
					stderr: errText,
					errorCode,
				});
			},
		);
	});
}

export type ValidateGitHubRepoResult =
	| { ok: true; owner: string; repo: string; slug: string }
	| { ok: false; reason: string };

function isAsciiControl(char: string): boolean {
	const code = char.charCodeAt(0);
	return code <= 0x1f || code === 0x7f;
}

/**
 * Validates a GitHub `owner/repo` slug per R7 step 2:
 * - exactly two segments separated by `/`
 * - owner: ASCII alphanumerics and hyphens (must start with alphanumeric)
 * - repo: ASCII alphanumerics, `.`, `_`, `-` (rejects `.` and `..`)
 * - rejects empty, whitespace, shell metacharacters, URLs, absolute paths, and >2 segments
 */
export function validateGitHubRepoSlug(raw: unknown): ValidateGitHubRepoResult {
	if (typeof raw !== "string") return { ok: false, reason: "not-string" };
	if (raw.length === 0) return { ok: false, reason: "empty" };
	if (/\s/.test(raw) || [...raw].some(isAsciiControl)) return { ok: false, reason: "whitespace-or-control" };
	if (raw.includes("://") || raw.includes("\\") || raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) {
		return { ok: false, reason: "url-or-path" };
	}

	const parts = raw.split("/");
	if (parts.length !== 2) return { ok: false, reason: "segment-count" };

	const [owner, repo] = parts;
	if (!OWNER_SEGMENT_RE.test(owner)) return { ok: false, reason: "invalid-owner" };
	if (repo === "." || repo === ".." || !REPO_SEGMENT_RE.test(repo)) {
		return { ok: false, reason: "invalid-repo" };
	}

	return { ok: true, owner, repo, slug: `${owner}/${repo}` };
}

/**
 * Strips credentials, query strings, and fragments from a git remote URL for
 * local display only. Returns `"없음"` when missing or empty.
 */
export function sanitizeGitOriginUrl(raw: string | null | undefined): string {
	if (typeof raw !== "string") return "없음";
	const cleaned = [...raw].filter((char) => !isAsciiControl(char)).join("").trim();
	if (cleaned.length === 0) return "없음";

	if (cleaned.includes("://")) {
		try {
			const parsed = new URL(cleaned);
			parsed.username = "";
			parsed.password = "";
			parsed.search = "";
			parsed.hash = "";
			return parsed.toString();
		} catch {
			const stripped = cleaned.replace(/:\/\/[^/@\s]+@/, "://").replace(/[?#].*$/, "");
			return stripped.length > 0 ? stripped : "없음";
		}
	}

	const scpMatch = /^[^/\s:@]+(?::[^/\s@]*)?@([^/\s:]+:.+)$/.exec(cleaned);
	if (scpMatch) {
		const stripped = scpMatch[1].replace(/[?#].*$/, "");
		return stripped.length > 0 ? stripped : "없음";
	}

	const stripped = cleaned.replace(/[?#].*$/, "");
	return stripped.length > 0 ? stripped : "없음";
}

export type ParsedInteractiveSetupInput =
	| { matched: false }
	| { matched: true; args: string };

/**
 * Matches interactive `/skill:xiegent-setup` (with optional surrounding whitespace
 * or trailing arguments). Does not match other skills like `/skill:xiegent-setup-other`.
 */
export function parseInteractiveSetupInput(text: unknown): ParsedInteractiveSetupInput {
	if (typeof text !== "string") return { matched: false };
	const trimmed = text.trim();
	if (trimmed === SKILL_SETUP_COMMAND_TEXT) {
		return { matched: true, args: "" };
	}
	if (trimmed.startsWith(SKILL_SETUP_COMMAND_TEXT)) {
		const rest = trimmed.slice(SKILL_SETUP_COMMAND_TEXT.length);
		if (/^\s/.test(rest)) {
			return { matched: true, args: rest.trim() };
		}
	}
	return { matched: false };
}

function isNonInteractiveContext(ctx: SetupCommandContext | undefined): boolean {
	if (ctx?.hasUI !== true) return true;
	if (ctx?.mode === "print" || ctx?.mode === "json") return true;
	return false;
}

function parseDiagnosticItems(stdout: string): DiagnosticCheckItem[] | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stdout);
	} catch {
		return null;
	}
	if (!Array.isArray(parsed)) return null;

	const items: DiagnosticCheckItem[] = [];
	for (const entry of parsed) {
		if (!isRecord(entry)) return null;
		const status = entry.status;
		if (status !== "pass" && status !== "warn" && status !== "fail" && status !== "info") {
			return null;
		}
		if (typeof entry.label !== "string") return null;
		items.push({
			id: typeof entry.id === "string" ? entry.id : "unknown",
			status,
			label: entry.label,
			detail: typeof entry.detail === "string" ? entry.detail : undefined,
			fix: typeof entry.fix === "string" ? entry.fix : undefined,
		});
	}
	return items;
}

export function formatDiagnosticsSummary(checks: readonly DiagnosticCheckItem[]): {
	hasFail: boolean;
	hasWarn: boolean;
	text: string;
} {
	let hasFail = false;
	let hasWarn = false;
	const lines: string[] = [];

	for (const item of checks) {
		if (item.status === "fail") hasFail = true;
		if (item.status === "warn") hasWarn = true;
		const mark = STATUS_MARKS[item.status] ?? item.status;
		const head = `[${mark}] ${item.label}${item.detail ? `: ${item.detail}` : ""}`;
		lines.push(item.fix ? `${head}\n  고치는 법: ${item.fix}` : head);
	}

	return { hasFail, hasWarn, text: lines.join("\n") };
}

/**
 * Step 1: Run `skills/xiegent-setup/check.mjs --json` and display results.
 * Stops the flow on any required `fail` item or execution/parse failure.
 */
export async function runSetupDiagnostics(
	ctx: SetupCommandContext,
	opts: SetupFlowOptions = {},
): Promise<DiagnosticsStepOutcome> {
	const env = opts.env ?? process.env;
	const installRoot = opts.installRoot ?? DEFAULT_INSTALL_ROOT;
	const nodeBin = opts.nodeBin ?? process.execPath;
	const runner = opts.commandRunner ?? defaultSetupCommandRunner;
	const checkScriptPath = path.join(installRoot, "skills", "xiegent-setup", "check.mjs");

	const res = await runner({
		file: nodeBin,
		args: [checkScriptPath, "--json"],
		cwd: installRoot,
		env,
		windowsHide: true,
		shell: false,
	});

	const checks = parseDiagnosticItems(res.stdout);
	if (!checks) {
		ctx.ui?.notify?.(MSG_DIAG_ERROR, "error");
		return { ok: false, status: "diagnostics-error" };
	}

	const summary = formatDiagnosticsSummary(checks);
	if (summary.hasFail) {
		ctx.ui?.notify?.(summary.text, "error");
		return {
			ok: false,
			status: "diagnostics-failed",
			checks,
			summaryText: summary.text,
		};
	}

	if (!res.ok) {
		ctx.ui?.notify?.(MSG_DIAG_ERROR, "error");
		return { ok: false, status: "diagnostics-error", checks, summaryText: summary.text };
	}

	ctx.ui?.notify?.(summary.text, summary.hasWarn ? "warning" : "info");
	return {
		ok: true,
		status: "passed",
		checks,
		summaryText: summary.text,
	};
}

type PathProbeResult =
	| { kind: "missing" }
	| { kind: "dir" }
	| { kind: "symlink" }
	| { kind: "other" }
	| { kind: "error" };

function probePrivatePath(targetPath: string, fsOps?: SetupFsOps): PathProbeResult {
	const lstat = fsOps?.lstatSync ?? fs.lstatSync;
	try {
		const st = lstat(targetPath);
		if (st.isSymbolicLink()) return { kind: "symlink" };
		if (st.isDirectory()) return { kind: "dir" };
		return { kind: "other" };
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { kind: "missing" };
		return { kind: "error" };
	}
}

/**
 * Step 2: Check existing private repo dir or prompt to clone + apply overlay.
 * Never deletes partial directories on failure and never leaks raw paths,
 * private remote strings, or raw command error output in user notifications.
 */
export async function runPrivateRepoStep(
	ctx: SetupCommandContext,
	opts: SetupFlowOptions = {},
): Promise<PrivateRepoStepOutcome> {
	const env = opts.env ?? process.env;
	const homedir = opts.homedir ?? os.homedir();
	const installRoot = opts.installRoot ?? DEFAULT_INSTALL_ROOT;
	const nodeBin = opts.nodeBin ?? process.execPath;
	const runner = opts.commandRunner ?? defaultSetupCommandRunner;
	const mkdir = opts.fsOps?.mkdirSync ?? fs.mkdirSync;
	const privateDir = resolvePrivateDir(env, homedir);
	if (!path.isAbsolute(privateDir)) {
		ctx.ui?.notify?.(MSG_PRIVATE_RELATIVE_DIR, "warning");
		return { ok: true, status: "skipped-invalid-private-dir" };
	}

	const initialProbe = probePrivatePath(privateDir, opts.fsOps);
	if (initialProbe.kind === "dir") {
		const originRes = await runner({
			file: "git",
			args: ["-C", privateDir, "remote", "get-url", "origin"],
			cwd: homedir,
			env,
			windowsHide: true,
			shell: false,
		});
		const origin = sanitizeGitOriginUrl(originRes.ok ? originRes.stdout : "");
		const hasOverlay = existingOverlayDir(privateDir) !== undefined;
		const overlayLabel = hasOverlay ? "overlay 있음" : "overlay 없음";
		ctx.ui?.notify?.(`기존 비공개 저장소 — origin: ${origin}, ${overlayLabel}`, "info");
		return { ok: true, status: "existing-dir", origin, hasOverlay };
	}

	if (initialProbe.kind === "symlink" || initialProbe.kind === "other") {
		ctx.ui?.notify?.(MSG_PRIVATE_NON_DIR, "warning");
		return { ok: true, status: "existing-non-directory" };
	}

	if (initialProbe.kind === "error") {
		ctx.ui?.notify?.(MSG_PRIVATE_INSPECT_ERR, "warning");
		return { ok: true, status: "inspect-error" };
	}

	let hasPrivate = false;
	if (typeof ctx.ui?.confirm === "function") {
		try {
			hasPrivate = (await ctx.ui.confirm(PRIVATE_REPO_CONFIRM_TITLE, MSG_PRIVATE_CONFIRM_BODY)) === true;
		} catch {
			hasPrivate = false;
		}
	}
	if (!hasPrivate) {
		return { ok: true, status: "skipped-no" };
	}

	let rawRepo: string | undefined;
	if (typeof ctx.ui?.input === "function") {
		try {
			rawRepo = await ctx.ui.input(MSG_PRIVATE_INPUT_TITLE, MSG_PRIVATE_INPUT_PLACEHOLDER);
		} catch {
			rawRepo = undefined;
		}
	}
	if (rawRepo === undefined) {
		return { ok: true, status: "skipped-cancel" };
	}

	const validated = validateGitHubRepoSlug(rawRepo);
	if (!validated.ok) {
		ctx.ui?.notify?.(MSG_PRIVATE_INVALID_INPUT, "warning");
		return { ok: true, status: "skipped-invalid-input" };
	}

	const authRes = await runner({
		file: "gh",
		args: ["auth", "status"],
		cwd: homedir,
		env,
		windowsHide: true,
		shell: false,
	});

	let useGitFallback = false;
	if (!authRes.ok) {
		if (authRes.errorCode === "ENOENT") {
			useGitFallback = true;
		} else {
			ctx.ui?.notify?.(MSG_PRIVATE_GH_LOGIN, "warning");
			return { ok: true, status: "skipped-gh-not-logged-in" };
		}
	}

	// Re-check immediately before cloning to avoid overwriting a raced destination.
	const preCloneProbe = probePrivatePath(privateDir, opts.fsOps);
	if (preCloneProbe.kind !== "missing") {
		ctx.ui?.notify?.(MSG_PRIVATE_RACE_EXISTS, "warning");
		return { ok: true, status: "skipped-race-exists" };
	}

	try {
		mkdir(path.dirname(privateDir), { recursive: true });
	} catch {
		ctx.ui?.notify?.(MSG_PRIVATE_CLONE_FAILED, "warning");
		return { ok: true, status: "clone-failed" };
	}

	const cloneEnv: NodeJS.ProcessEnv = {
		...env,
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "Never",
		GH_PROMPT_DISABLED: "1",
	};

	const cloneReq: SetupProcessRequest = useGitFallback
		? {
				file: "git",
				args: ["clone", "--quiet", "--", `https://github.com/${validated.slug}.git`, privateDir],
				cwd: homedir,
				env: cloneEnv,
				windowsHide: true,
				shell: false,
			}
		: {
				file: "gh",
				args: ["repo", "clone", "--", validated.slug, privateDir],
				cwd: homedir,
				env: cloneEnv,
				windowsHide: true,
				shell: false,
			};

	const cloneRes = await runner(cloneReq);
	if (!cloneRes.ok) {
		ctx.ui?.notify?.(MSG_PRIVATE_CLONE_FAILED, "warning");
		return { ok: true, status: "clone-failed" };
	}

	const applyScriptPath = path.join(installRoot, "scripts", "portable-env-apply.mjs");
	const applyRes = await runner({
		file: nodeBin,
		args: [applyScriptPath],
		cwd: installRoot,
		env: { ...env, XIEGENT_PRIVATE_DIR: privateDir },
		windowsHide: true,
		shell: false,
	});
	if (!applyRes.ok) {
		ctx.ui?.notify?.(MSG_PRIVATE_APPLY_FAILED, "warning");
		return { ok: true, status: "apply-failed" };
	}

	ctx.ui?.notify?.(MSG_PRIVATE_CLONED_APPLIED, "info");
	return {
		ok: true,
		status: "cloned-and-applied",
		method: useGitFallback ? "git" : "gh",
	};
}

/**
 * Step 3: Guide `/login` (and `/login openai-codex`), then either run R5/R6
 * recommendation immediately or defer to `/xiegent-recommend-models` in session memory.
 */
export async function runLoginAndRecommendStep(
	ctx: SetupCommandContext,
	opts: SetupFlowOptions = {},
): Promise<LoginRecommendStepOutcome> {
	ctx.ui?.notify?.(MSG_LOGIN_GUIDE, "info");

	let choice: string | undefined;
	if (typeof ctx.ui?.select === "function") {
		try {
			choice = await ctx.ui.select(MSG_LOGIN_SELECT_TITLE, [
				LOGIN_CHOICE_NOW,
				LOGIN_CHOICE_AFTER,
			]);
		} catch {
			choice = undefined;
		}
	}

	if (choice === LOGIN_CHOICE_AFTER) {
		if (opts.resumeState) {
			opts.resumeState.pendingOptional = true;
		}
		ctx.ui?.notify?.(MSG_LOGIN_DEFERRED, "info");
		return { status: "deferred-for-login" };
	}

	// Both `LOGIN_CHOICE_NOW` and dismissing the dialog (`undefined`) proceed with current login.
	const recommendation = opts.runRecommendation ? await opts.runRecommendation(ctx) : undefined;
	return { status: "recommended", recommendation };
}

/**
 * Full R7 setup flow: diagnostics -> private repo -> login & model recommend -> optional checklist.
 */
export async function runSetupFlow(
	ctx: SetupCommandContext,
	opts: SetupFlowOptions = {},
): Promise<SetupFlowOutcome> {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1 || resolveExecutionMode({ env }) === "C") {
		return { ok: true, status: "child-session" };
	}
	if (isNonInteractiveContext(ctx)) {
		return { ok: true, status: "non-interactive" };
	}

	// Starting setup directly discards any previous deferred resume state.
	if (opts.resumeState) {
		opts.resumeState.pendingOptional = false;
	}

	const diagnostics = await runSetupDiagnostics(ctx, opts);
	if (!diagnostics.ok) {
		return { ok: false, status: diagnostics.status, diagnostics };
	}

	const privateRepo = await runPrivateRepoStep(ctx, opts);
	const loginRecommend = await runLoginAndRecommendStep(ctx, opts);
	if (loginRecommend.status === "deferred-for-login") {
		return {
			ok: true,
			status: "awaiting-login-resume",
			diagnostics,
			privateRepo,
			loginRecommend,
		};
	}

	const runOptional = opts.runOptional ?? runOptionalChecklist;
	const optional = await runOptional(ctx, {
		installRoot: opts.installRoot,
		agentDir: opts.agentDir,
		settingsPath: opts.settingsPath,
		homedir: opts.homedir,
		env,
		...opts.optionalOptions,
	});

	return {
		ok: true,
		status: "completed",
		diagnostics,
		privateRepo,
		loginRecommend,
		optional,
	};
}

/**
 * Shared command body for `/xiegent-setup` and interactive `/skill:xiegent-setup`.
 */
export async function runSetupCommand(
	args: string,
	ctx: SetupCommandContext,
	opts: SetupFlowOptions = {},
): Promise<SetupFlowOutcome> {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1 || resolveExecutionMode({ env }) === "C") {
		return { ok: true, status: "child-session" };
	}
	if (isNonInteractiveContext(ctx)) {
		return { ok: true, status: "non-interactive" };
	}
	if (typeof args === "string" && args.trim().length > 0) {
		ctx.ui?.notify?.(MSG_SETUP_NO_ARGS, "warning");
		return { ok: false, status: "invalid-args" };
	}
	return await runSetupFlow(ctx, opts);
}

/**
 * Raw `input` event handler delegating interactive `/skill:xiegent-setup` to the
 * same command body. Extension-injected, non-interactive, and child inputs pass through.
 */
export async function handleSetupInputEvent(
	event: SetupInputEvent | undefined,
	ctx: SetupCommandContext,
	opts: SetupFlowOptions = {},
): Promise<SetupInputResult> {
	const env = opts.env ?? process.env;
	if (taskDepth(env) >= 1 || resolveExecutionMode({ env }) === "C") return { action: "continue" };
	if (event?.source !== "interactive") return { action: "continue" };
	if (isNonInteractiveContext(ctx)) return { action: "continue" };

	const parsed = parseInteractiveSetupInput(event.text);
	if (!parsed.matched) return { action: "continue" };

	try {
		await runSetupCommand(parsed.args, ctx, opts);
	} catch {
		ctx.ui?.notify?.("xiegent 설정 중 오류가 발생했습니다. 다시 시도하세요.", "error");
	}
	return { action: "handled" };
}
