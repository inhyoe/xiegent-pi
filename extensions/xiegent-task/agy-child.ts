/**
 * Headless agy child for xiegent-task (docs/specs/2026-12-03-pibolt-agy-headless-design.md, Requirement 2-5).
 *
 * A category (or one of its fallbacks) whose model starts with `agy/` runs the unmodified Antigravity CLI in
 * headless stream-json mode instead of a pi child. The process boundary is fixed here:
 * - argv is a constant list (agyArgs): no user or model text ever reaches it, and
 *   `--dangerously-skip-permissions` is never passed. The prompt travels on stdin as one stream-json line.
 * - `--settings` pins the session to agy's standard `default` mode (`agentMode: ""`), the `request-review`
 *   tool preset, and deny rules for writes, commands, MCP and web tools. agy 1.5.21 ignores `--mode default`
 *   ("unrecognized --mode value") and rejects `agentMode: "default"`, so the design's `--mode default` (E4) is
 *   carried by this settings object instead.
 * - Read-only reviewer and cross-review runs use the repository as cwd; write runs use a separate clone with
 *   the write profile. Other read-only runs (including multimodal) use an empty temporary folder with copies of
 *   `mustRead` files. A new entry or a changed or missing copy fails the attempt. The folder is then removed.
 * - The child environment is built from an empty map (agyChildEnv, design R2 "환경 경계"): `CLOUD_CODE_URL`, proxies, keys
 *   and every other parent variable stay out; nothing here opens agy's credential files.
 * - The task timeout is handed to `--print-timeout`; 30 s past it the process tree is killed (killRpcTree).
 * The result is the last `result` event of the stdout NDJSON. A failed attempt moves to the category's
 * fallback once (runAgyChain); agy not found leaves the line "agy를 찾지 못함".
 */
import { ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { taskDepth } from "../shared/task-env.ts";
import { redactText } from "../shared/redact.ts";
import { AGY_INLINE_CONTROL, AGY_INLINE_READ_MAX_FILE_BYTES, AGY_INLINE_TOO_LARGE, AGY_MISSING_INPUT, inlineReadsBody, oneLineInputName, safeFileName, sanitizeAgyText } from "./inline-reads.ts";

export { AGY_INLINE_READ_MAX_FILE_BYTES, AGY_MISSING_INPUT, sanitizeAgyText };
import { isSecretPath } from "../xiegent-memory/secret-paths.ts";
import { limitKind } from "./retry.ts";
import { agyAllowedEnv, agyPathDirectory, probeAgyUsage } from "./agy-usage.ts";
import {
	type ChildSpec,
	type ChildState,
	type RunChildOpts,
	MAX_ITEMS_KEPT,
	appendStderr,
	cap,
	emptyToolTiming,
	ensureRpcGroupHooks,
	hasOsPid,
	isDone,
	killRpcTree,
	maskModel,
	maskSecrets,
	recordToolTiming,
	resolveSlots,
	rpcGroupPids,
	runChild,
	stderrExcerpt,
	timeoutText,
} from "./child-run.ts";

// The timeout wording lives beside the pi child's (child-run.ts); both children state a time limit the same way.
export { timeoutText };

const AGY_MODEL_PREFIX = "agy/";
/** Environment variable naming the agy executable (a test puts a fake node script here). */
const AGY_BIN_ENV = "XIEGENT_AGY_BIN";
/** The one line a missing agy leaves (Requirement 3, scenario 3-4). */
export const AGY_NOT_FOUND = "agy not found";
/** Start of a resume error: agy refused the conversation or did not report it (never shown as a fresh success). */
export const AGY_RESUME_FAILED = "agy resume failed";
/** The line a child that created or changed a file in its folder leaves (E4 reinforcement). */
export const AGY_WROTE_FILES = "child created or modified files";
/** Heading of the soft-denied actions appended to the report (scenario 3-2). */
export const AGY_DENIED_HEADING = "Actions denied in read-only mode";
/** Error of a reviewer turn whose last answer has no PASS/FAIL first line: no review, so the next reviewer takes it. */
export const AGY_NO_VERDICT = "no agy review verdict: first line of the last answer is not PASS/FAIL";
/** Targets whose report must open with a PASS or FAIL line (team rules; the auto-review parser checks the same lines). */
const REVIEW_TARGETS: ReadonlySet<string> = new Set(["agent:reviewer", "agent:security-reviewer"]);
/** Targets that read the repository they review (spec.cwd), with the same read-only deny settings. */
const REPO_READ_TARGETS: ReadonlySet<string> = new Set(["agent:reviewer", "category:cross-review"]);
/**
 * Appended to a read-only review run's prompt. Such a run cannot run commands (the read-only settings deny them), so a
 * check that needs running would otherwise read as a FAIL: every agy reviewer FAIL from 2026-12-05 to 12-08 (4 of 12
 * runs) was a denied command, not a defect, and in the auto-review loop that FAIL spends a fix round. The lead runs the
 * checks itself (decision 2026-12-07, agy stays a reviewer candidate).
 */
export const AGY_REVIEW_NO_COMMANDS =
	"This review run is read-only: you cannot run commands, tests, git or MCP tools, and the lead runs the checks itself. " +
	"Judge every criterion you can by reading the files, citing path:line. Mark a criterion that needs a command as NOT RUN, " +
	"not as failed, and use results the prompt already gives. Answer FAIL only for a defect you found in the code or the " +
	"documents, with its path:line; with no such defect, answer PASS and list the NOT RUN checks.";
export const AGY_REVIEW_FIX_NOTE =
	'This review run edits a private copy of the repository. Fix every blocking defect yourself with your file tools, in any file of your working folder except anything under .git, .xiegent, .pi or extensions/xiegent-guard, the design-gate protected paths, secret files (such as .env or key files) and the root .gitmodules: a change there discards all your fixes. You cannot run commands, tests, git or MCP tools, and you cannot commit; after your fixes the lead runs the checks. Do not report a fix as untested because you could not run it, and mark a criterion that needs a command as NOT RUN. Answer PASS or FAIL alone on the first line of your last message, then cite path:line evidence and list every edit under "Fixes applied".';
const VERDICT_LINES: ReadonlySet<string> = new Set(["PASS", "**PASS**", "FAIL", "**FAIL**"]);
/**
 * agent_response text a reviewer run may collect in all, in characters (UTF-16 code units, as the strings hold them).
 * Answers are kept whole (never cut before they are redacted, so a secret is always masked as a whole); a run that sends
 * more is no review and goes to the next reviewer. 256K keeps the private-key scan of redactText, quadratic on crafted
 * input, at about 65 ms (measured 2026-12-07: 59K 5 ms, 256K 65 ms, 512K 249 ms).
 */
export const AGY_ANSWER_MAX = 256 * 1024;
/** Answer steps a reviewer run may finish; a real review has one per progress note, far fewer. */
export const AGY_ANSWER_STEPS_MAX = 4096;
/**
 * True when the first line passes the first-line rule of the auto-review parser (parseReviewVerdict in auto-review.ts):
 * blank lines are only spaces or tabs ended by LF or CRLF, the line ends at LF, CRLF, U+2028 or U+2029 (a lone CR fails),
 * and it is exactly PASS, FAIL, **PASS** or **FAIL** with spaces or tabs around. It is a copy, not an import: auto-review.ts
 * reaches this file through child-run.ts, and a dynamic import of a .ts file depends on the extension loader.
 * tests/agy-reviewer-verdict.test.mjs checks that both agree.
 */
export function hasVerdictLine(text: string): boolean {
	let i = 0;
	for (;;) {
		let j = i;
		while (j < text.length && (text[j] === " " || text[j] === "\t")) j++;
		if (text[j] === "\n") { i = j + 1; continue; }
		if (text[j] === "\r" && text[j + 1] === "\n") { i = j + 2; continue; }
		break;
	}
	let end = i;
	while (end < text.length && !"\r\n\u2028\u2029".includes(text[end])) end++;
	if (text[end] === "\r" && text[end + 1] !== "\n") return false;
	return VERDICT_LINES.has(text.slice(i, end).replace(/^[ \t]+|[ \t]+$/g, ""));
}
/** Error prefix when a secret or credential file is blocked from copying into an agy child's folder. */
export const AGY_SECRET_INPUT_BLOCKED = "cannot pass secret or credential file to agy child";
/** Kill the process tree this long after the task timeout when agy has not ended by itself. */
const AGY_KILL_GRACE_MS = 30_000;
/** agy's own wording when its --print-timeout ends the run (`result.error`, or its `[agy] ...` stderr line). */
const AGY_PRINT_TIMEOUT_RE = /^(?:\[agy\] )?print timeout after /m;
/** Longest soft-deny excerpt appended to a report. */
const AGY_DENIED_MAX = 2000;
/** Upper bound of the input files copied into the child's folder. */
const AGY_INPUT_MAX_BYTES = 512 * 1024 * 1024;
/** Environment variable that would redirect agy's requests (a proxy); never passed to the child (E6). */
/**
 * Programs the installed xiegent-agy plugin's hooks start by name: node runs every hook (`node ./hooks/*.mjs`), git and
 * rg serve the guards, PowerShell the Windows ones. A child whose PATH lacks node fails every PreToolUse hook, so agy
 * refuses each shell and write tool call, and silently skips the other hooks (2026-12-07 measurement, agy 1.5.21).
 */
const AGY_HOOK_TOOLS = ["node", "git", "rg"];
const AGY_HOOK_TOOLS_WIN32 = ["powershell"];
/** Home subdirectories holding credentials or local agent state that must never be copied into an agy child. */
const AGY_CREDENTIAL_HOME_DIRS: readonly (readonly string[])[] = [
	[".gemini"],
	[".pi"],
	[".ssh"],
	[".aws"],
	[".claude"],
	[".codex"],
	[".config", "gh"],
	[".xiegent"],
];
const AGY_EXPLICIT_MUST_READ = Symbol.for("xiegent.agy.explicitMustRead");
interface AgyExplicitMustReadCarrier {
	readonly [AGY_EXPLICIT_MUST_READ]?: readonly string[];
}

/** Attaches the task call's explicit `mustRead` entries so runAgyChild fails before spawning when one is missing. */
export function withAgyExplicitMustRead<T extends ChildSpec>(spec: T, explicit: readonly string[]): T {
	return explicit.length ? ({ ...spec, [AGY_EXPLICIT_MUST_READ]: [...explicit] } as T) : spec;
}

export function agyExplicitMustRead(spec: ChildSpec): readonly string[] | undefined {
	return (spec as ChildSpec & AgyExplicitMustReadCarrier)[AGY_EXPLICIT_MUST_READ];
}

/**
 * Session-only agy settings (never saved by agy): standard default mode, the request-review preset, non-workspace
 * access off, and deny rules that apply in every mode. A constant: nothing a user or model writes is part of it.
 */
export const AGY_SETTINGS_JSON =
	'{"agentMode":"","toolPermission":"request-review","allowNonWorkspaceAccess":false,"permissions":{"deny":["write_file(*)","command(*)","unsandboxed(*)","mcp(*)","read_url(*)","execute_url(*)"]}}';

export const AGY_WRITE_SETTINGS_JSON =
	'{"agentMode":"","toolPermission":"proceed-in-sandbox","enableTerminalSandbox":true,"allowNonWorkspaceAccess":false,"permissions":{"deny":["unsandboxed(*)","mcp(*)","read_url(*)","execute_url(*)"]}}';

export const isAgyModel = (model: string | undefined): model is string => typeof model === "string" && model.startsWith(AGY_MODEL_PREFIX);

/**
 * An agy conversation id usable as one argv value and one path segment (balanced spec R3): a letter or digit, then letters,
 * digits, `.`, `_`, `-`, at most 128 in all. The same rule as Xiegent-Agy's `isValidConversationId` (hooks/lib/runtime.mjs).
 */
export function validAgyConversationId(id: unknown): id is string {
	return typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(id);
}

/** The agy model name after `agy/`, or undefined when it is empty, has whitespace, starts with `-`, or has other characters. */
export function agyModelName(model: string | undefined): string | undefined {
	if (!isAgyModel(model)) return undefined;
	const name = model.slice(AGY_MODEL_PREFIX.length);
	return /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(name) ? name : undefined;
}

/**
 * The fixed argument list of one agy child. Only the validated model name and the timeout are data. A `-max` effort at the
 * end of the name runs as `-xhigh`: no child thinks at max (quality-first spec, Requirement 5). agy's Claude models stop at
 * `-high` (`agy models`), so a Claude `-xhigh` or `-max` runs as `-high` (balanced spec 2026-12-06, Scenario 1-6).
 */
function agyRunArgs(modelName: string, timeoutMs: number, profile: string[]): string[] {
	const seconds = Math.max(1, Math.ceil(timeoutMs / 1000));
	const capped = /^claude-/i.test(modelName) ? modelName.replace(/-(?:xhigh|max)$/i, "-high") : modelName.replace(/-max$/i, "-xhigh");
	return ["--input-format", "stream-json", "--output-format", "stream-json", ...profile, "--model", capped, "--print-timeout", `${seconds}s`];
}

export function agyArgs(modelName: string, timeoutMs: number): string[] {
	return agyRunArgs(modelName, timeoutMs, ["--settings", AGY_SETTINGS_JSON]);
}

export function agyWriteArgs(modelName: string, timeoutMs: number): string[] {
	return agyRunArgs(modelName, timeoutMs, ["--mode", "accept-edits", "--settings", AGY_WRITE_SETTINGS_JSON]);
}

/** The one stdin line: `{"event":"user","message":{"content":<text>}}` and a newline. */
function agyStdinLine(text: string): string {
	return `${JSON.stringify({ event: "user", message: { content: sanitizeAgyText(text) } })}\n`;
}

/**
 * The hook programs (AGY_HOOK_TOOLS) as the host finds them: for each name, the first absolute PATH folder of `env` that
 * holds it (`<name>.exe` on Windows). Relative and empty PATH entries are skipped, so a folder the child's cwd could
 * supply never counts. Only these files' folders reach the child's PATH, never the parent's PATH as a whole.
 */
export function agyHookTools(env: NodeJS.ProcessEnv, platform: string = process.platform, exists?: (p: string) => boolean): string[] {
	const win = platform === "win32";
	const p = win ? path.win32 : path.posix;
	const raw = (win ? envValue(env, "PATH") : env.PATH) ?? "";
	// Keep separators inside quoted Windows entries from becoming standalone PATH entries.
	const dirs = (win ? raw.replace(/"[^"]*(?:"|$)/g, '"') : raw).split(win ? ";" : ":");
	const runnable = exists ?? ((file: string): boolean => {
		if (!isFile(file)) return false;
		if (win) return true;
		try { fs.accessSync(file, fs.constants.X_OK); return true; } catch { return false; }
	});
	const remaining = new Set(win ? [...AGY_HOOK_TOOLS, ...AGY_HOOK_TOOLS_WIN32] : AGY_HOOK_TOOLS);
	const found: string[] = [];
	// Preserve parent directory precedence even when several of these tools share a folder.
	for (const dir of dirs) {
		if (!remaining.size) break;
		if (!agyPathDirectory(dir, platform)) continue;
		for (const name of remaining) {
			const file = win ? p.join(dir, `${name}.exe`) : `${dir}/${name}`;
			if (!runnable(file)) continue;
			found.push(file);
			remaining.delete(name);
		}
	}
	return found;
}

/**
 * The agy child's environment (design R2 "환경 경계"): agyAllowedEnv from an empty map, with PATH made of the folders
 * of the resolved agy executable (`exe`) and of the hook programs (agyHookTools) plus the OS folders; TMP, TEMP and TMPDIR
 * set to the run's own folder `tmp`; the pi child's PI_TASK_DEPTH; agy's updater off. No other parent variable passes.
 */
export function agyChildEnv(
	base: NodeJS.ProcessEnv,
	depth: number,
	opts: { exe?: readonly string[]; tmp?: string; platform?: string; exists?: (p: string) => boolean } = {},
): NodeJS.ProcessEnv {
	const platform = opts.platform ?? process.platform;
	return agyAllowedEnv(base, depth, [...agyHookTools(base, platform, opts.exists), ...(opts.exe ?? [])], opts.tmp, platform);
}

export interface AgyInvocation {
	command: string;
	/** Arguments before agyArgs (the script path when the executable is a JavaScript file). */
	prefix: string[];
	/** The resolved executable path. */
	bin: string;
}

const envValue = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
	if (env[name] !== undefined) return env[name];
	const key = Object.keys(env).find((k) => k.toUpperCase() === name.toUpperCase());
	return key === undefined ? undefined : env[key];
};
const isFile = (p: string): boolean => {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
};

/**
 * The agy executable: `XIEGENT_AGY_BIN` when set (a missing file there is "not found", PATH is not searched),
 * else `agy` on PATH (`agy.exe` on Windows: a `.cmd` cannot run without a shell), else
 * `%LOCALAPPDATA%\agy\bin\agy.exe` on Windows. A `.js`/`.mjs`/`.cjs` file runs with node.
 */
export function resolveAgyBin(opts: { env: NodeJS.ProcessEnv; platform?: string; exists?: (p: string) => boolean; nodePath?: string }): AgyInvocation | undefined {
	const platform = opts.platform ?? process.platform;
	const exists = opts.exists ?? isFile;
	const win = platform === "win32";
	const p = win ? path.win32 : path.posix;
	const wrap = (bin: string): AgyInvocation => {
		if (/\.(?:m|c)?js$/i.test(bin)) return { command: opts.nodePath ?? nodeExecutable(), prefix: [bin], bin };
		return { command: bin, prefix: [], bin };
	};
	const override = envValue(opts.env, AGY_BIN_ENV);
	if (override !== undefined && override.trim() !== "") return exists(override) ? wrap(override) : undefined;
	const pathList = envValue(opts.env, "PATH") ?? "";
	for (const dir of pathList.split(win ? ";" : ":")) {
		if (!dir.trim()) continue;
		const candidate = p.join(dir.trim(), win ? "agy.exe" : "agy");
		if (exists(candidate)) return wrap(candidate);
	}
	if (win) {
		const local = envValue(opts.env, "LOCALAPPDATA");
		if (local) {
			const candidate = p.join(local, "agy", "bin", "agy.exe");
			if (exists(candidate)) return wrap(candidate);
		}
	}
	return undefined;
}

function nodeExecutable(): string {
	const exe = path.basename(process.execPath).toLowerCase();
	return /^(node|bun)(\.exe)?$/.test(exe) ? process.execPath : "node";
}

/** sha256 of a file, read in chunks so a large video is never held in memory at once. */
function sha256File(file: string): string {
	const hash = createHash("sha256");
	const fd = fs.openSync(file, "r");
	try {
		const buf = Buffer.alloc(1024 * 1024);
		for (;;) {
			const n = fs.readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			hash.update(buf.subarray(0, n));
		}
	} finally {
		fs.closeSync(fd);
	}
	return hash.digest("hex");
}

/** Every entry under `dir`, relative and with `/` separators (directories, files and links alike). */
function listEntries(dir: string): string[] {
	const out: string[] = [];
	const walk = (rel: string): void => {
		for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
			const child = rel ? `${rel}/${ent.name}` : ent.name;
			out.push(child);
			if (ent.isDirectory() && !ent.isSymbolicLink()) walk(child);
		}
	};
	walk("");
	return out.sort();
}

interface AgyInput {
	/** Name inside the child's folder. */
	name: string;
	source: string;
	sha256: string;
}

export interface CopyAgyInputsOpts {
	baseCwd: string;
	env: NodeJS.ProcessEnv;
	platform: string;
	explicit?: readonly string[];
}

function agyHomeDirs(env: NodeJS.ProcessEnv): string[] {
	const out: string[] = [];
	const add = (v: string | undefined): void => {
		const t = v?.trim();
		if (t && !out.includes(t)) out.push(t);
	};
	add(envValue(env, "HOME"));
	add(envValue(env, "USERPROFILE"));
	try { add(os.homedir()); } catch { /* ignore */ }
	return out;
}

function canonicalPath(p: string, platform: string): string {
	const norm = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
	return platform === "win32" ? norm.toLowerCase() : norm;
}

/** Native calls: they expand a Windows 8.3 short name, as the input files are resolved, so a home folder given by its short name still covers them. */
function resolveWithRealAncestors(p: string): string {
	try {
		return fs.realpathSync.native(p);
	} catch {
		const abs = path.resolve(p);
		const tail: string[] = [];
		let cur = abs;
		for (;;) {
			const parent = path.dirname(cur);
			if (parent === cur) return abs;
			tail.unshift(path.basename(cur));
			cur = parent;
			try {
				return path.join(fs.realpathSync.native(cur), ...tail);
			} catch {
				/* keep climbing */
			}
		}
	}
}

/** Credential-folder key: also folds case on macOS, whose default volumes ignore it (fails closed on a case-sensitive one). */
function credPathKey(p: string, platform: string): string {
	const c = canonicalPath(p, platform);
	return platform === "darwin" ? c.toLowerCase() : c;
}

function isInsideAnyDir(candidate: string, dirs: readonly string[], platform: string): boolean {
	const c = credPathKey(candidate, platform);
	for (const d of dirs) {
		if (c === d || c.startsWith(`${d}/`)) return true;
	}
	return false;
}

function resolveAgyInputPath(raw: string, baseCwd: string, homeDirs: readonly string[]): string {
	const s = String(raw ?? "");
	const home = homeDirs[0] ?? os.homedir();
	if (s === "~") return path.resolve(home);
	if (s.startsWith("~/") || s.startsWith("~\\")) return path.resolve(path.join(home, s.slice(2)));
	return path.resolve(baseCwd, s);
}

/**
 * Validates the named files (secret/credential boundaries, existence, regular file, total size) without reading them.
 * Resolves relative paths against `opts.baseCwd` (never process.cwd()). Throws a one-line error with only the file
 * basename when a file is blocked or missing.
 */
export function planAgyInputs(files: string[], opts: CopyAgyInputsOpts, maxFileBytes = Infinity, secretPolicy: "reject" | "mask" = "reject"): Parameters<typeof inlineReadsBody>[0] {
	const explicitList = opts.explicit ?? [];
	if (files.length === 0 && explicitList.length === 0) return [];
	const homeDirs = agyHomeDirs(opts.env);
	const credDirs: string[] = [];
	const addCred = (p: string): void => {
		const c = credPathKey(p, opts.platform);
		if (c && !credDirs.includes(c)) credDirs.push(c);
	};
	for (const home of homeDirs) {
		const realHome = resolveWithRealAncestors(home);
		for (const segs of AGY_CREDENTIAL_HOME_DIRS) {
			addCred(path.join(home, ...segs));
			addCred(path.join(realHome, ...segs));
		}
	}
	const candidates: { raw: string; required: boolean }[] = [
		...explicitList.map((raw) => ({ raw, required: true })),
		...files.map((raw) => ({ raw, required: opts.explicit === undefined })),
	];
	const seenResolved = new Set<string>();
	const planned: Parameters<typeof inlineReadsBody>[0] = [];
	// Only pi requests a placeholder. Keep secret handling inside the batch so the byte budget and deduplication cover every input.
	const handleSecret = (candidate: string, source: string, base: string): boolean => {
		if (!isSecretPath(candidate) && !isInsideAnyDir(candidate, credDirs, opts.platform)) return false;
		if (secretPolicy === "reject") throw new Error(`${AGY_SECRET_INPUT_BLOCKED}: ${oneLineInputName(base)}`);
		planned.push({ real: "", source, base, secret: true });
		return true;
	};
	let total = 0;
	for (const { raw, required } of candidates) {
		const resolved = resolveAgyInputPath(raw, opts.baseCwd, homeDirs);
		const key = canonicalPath(resolved, opts.platform);
		if (seenResolved.has(key)) continue;
		seenResolved.add(key);
		const fileName = safeFileName(raw);
		const displayName = oneLineInputName(fileName);
		// A Windows data-stream spelling (`.env::$DATA`, `a.txt:s`) is not the plain name the checks below see.
		if (opts.platform === "win32" && resolved.slice(path.parse(resolved).root.length).includes(":")) {
			throw new Error(`input names a Windows data stream: ${displayName}`);
		}
		if (handleSecret(resolved, resolved, fileName)) continue;
		let real: string;
		let st: fs.Stats;
		try {
			// The native call also expands Windows 8.3 short names, so the credential check sees the long folder name.
			real = fs.realpathSync.native(resolved);
			st = fs.statSync(real);
		} catch {
			if (!required) continue;
			throw new Error(`${AGY_MISSING_INPUT}: ${displayName}`);
		}
		if (handleSecret(real, resolved, fileName)) continue;
		if (!st.isFile()) throw new Error(`input is not a regular file: ${displayName}`);
		if (st.size > maxFileBytes) throw new Error(`${AGY_INLINE_TOO_LARGE}: ${displayName}`);
		total += st.size;
		if (total > AGY_INPUT_MAX_BYTES) throw Object.assign(new Error(`input files exceed ${AGY_INPUT_MAX_BYTES} bytes`), { inlineFile: displayName });
		planned.push({ real, source: resolved, base: fileName });
	}
	return planned;
}

/** Copies the validated named files into `dir`. */
function copyAgyInputs(files: string[], dir: string, opts: CopyAgyInputsOpts): AgyInput[] {
	const planned = planAgyInputs(files, opts);
	const out: AgyInput[] = [];
	const used = new Set<string>();
	for (const item of planned) {
		let name = item.base;
		for (let i = 2; used.has(name.toLowerCase()); i++) name = `${i}-${item.base}`;
		used.add(name.toLowerCase());
		const sha256 = sha256File(item.real);
		fs.copyFileSync(item.real, path.join(dir, name));
		out.push({ name, source: item.source, sha256 });
	}
	return out;
}

/**
 * The required-read files as prompt text for runs whose folder is not the files' folder (write clone, reviewer repository).
 * The text of each file comes from inlineReadsBody (inline-reads.ts), shared with pi children.
 */
function agyInlineReadsText(files: string[], opts: CopyAgyInputsOpts, repoRead: boolean): string {
	const planned = planAgyInputs(files, opts, AGY_INLINE_READ_MAX_FILE_BYTES);
	if (planned.length === 0) return "";
	const intro = repoRead
		? "Use the required-read file text below instead of opening those paths."
		: "The required-read paths of this task are outside your working folder and cannot be opened; use the file text below and do not open the paths.";
	return [intro, ...inlineReadsBody(planned)].join("\n");
}

/** What changed in the child's folder: new entries, and copies that changed or went missing. Empty when clean. */
function agyFolderChanges(dir: string, inputs: AgyInput[]): string[] {
	const expected = new Map(inputs.map((i) => [i.name, i.sha256]));
	const changes: string[] = [];
	let entries: string[];
	try {
		entries = listEntries(dir);
	} catch (e) {
		return [`folder unreadable: ${(e as Error).message}`];
	}
	const seen = new Set(entries);
	for (const entry of entries) {
		const want = expected.get(entry);
		if (want === undefined) changes.push(`new: ${entry}`);
		else {
			let got: string | undefined;
			try {
				got = fs.lstatSync(path.join(dir, entry)).isFile() ? sha256File(path.join(dir, entry)) : undefined;
			} catch {
				got = undefined;
			}
			if (got !== want) changes.push(`changed: ${entry}`);
		}
	}
	for (const name of expected.keys()) if (!seen.has(name)) changes.push(`missing: ${name}`);
	return changes;
}

/** Lines of agy's stderr that are soft-deny notices (a tool action that needed approval in headless mode). */
function softDenyNotices(stderr: string | undefined): string[] {
	if (!stderr) return [];
	return stderr
		.split(/\r\n|\n|\r/)
		.map((l) => l.trim())
		.filter((l) => l && /\b(?:soft-?denied|denied|not allowed|requires? approval|permissions?\.allow)\b/i.test(l));
}

/** The prompt agy receives: the category's system text, the task prompt, and the copied input names. */
function agyPromptText(spec: Pick<ChildSpec, "systemPrompt" | "prompt">, inputs: AgyInput[], inlineReads = "", reviewNote = ""): string {
	const parts = [spec.systemPrompt, spec.prompt, inlineReads];
	if (inputs.length) parts.push(`Input files (copied into your working folder; read them there):\n${inputs.map((i) => `- ${i.name}`).join("\n")}`);
	if (reviewNote) parts.push(reviewNote);
	return parts.filter((p) => p && p.trim()).join("\n\n");
}

export interface AgyRunOpts extends RunChildOpts {
	write?: { cloneDir: string };
	/**
	 * Continue this agy conversation (`--conversation <id>`, balanced spec R3). The id must be valid here and again right
	 * before argv is built; the turn succeeds only when agy reports the same id, never as a new conversation.
	 */
	conversation?: string;
	/** Kill the tree this long after the task timeout (default AGY_KILL_GRACE_MS). A test seam, by argument. */
	agyGraceMs?: number;
	/** Where a candidate skipped by its /usage check says why (the route log, never stderr). */
	agyNote?: (line: string) => void;
}

/** One agy attempt to its end, mutating `state` like runChild does for a pi child. Never throws for a child failure. */
export async function runAgyChild(spec: ChildSpec, state: ChildState, maxConcurrent: number, signal: AbortSignal | undefined, onChange: () => void, opts?: AgyRunOpts): Promise<ChildState> {
	const nowFn = opts?.now ?? (() => Date.now());
	const setT = opts?.setTimer ?? ((fn: () => void, ms: number) => { const h = setTimeout(fn, ms); (h as { unref?: () => void }).unref?.(); return h; });
	const clearT = opts?.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
	const baseEnv = opts?.codegraphOpts?.baseEnv ?? process.env;
	const platform = opts?.platform ?? process.platform;
	state.model = maskModel(spec.model);
	state.thinking = undefined; // agy takes no thinking level: the status line shows the bare agy/<model>
	const fail = (error: string, line?: string): ChildState => {
		Object.assign(state, { status: "error", error: redactText(error), endedAt: nowFn() });
		if (line) state.items.push({ type: "text", text: redactText(line) });
		if (!state.output) state.output = "(no output)";
		onChange();
		return state;
	};
	const name = agyModelName(spec.model);
	if (!name) return fail(`agy model name rejected: ${JSON.stringify(maskModel(spec.model) ?? "")} (letters, digits, '.', '_', '-' after agy/, not starting with '-')`);
	if (signal?.aborted || isDone(state)) {
		if (!isDone(state)) Object.assign(state, { status: "cancelled", error: "aborted", endedAt: nowFn() });
		return state;
	}
	const controller = resolveSlots(opts, maxConcurrent);
	let slot: Awaited<ReturnType<typeof controller.acquire>> | undefined;
	try {
		slot = await controller.acquire(spec.model, signal);
	} catch {
		if (!isDone(state)) {
			Object.assign(state, { status: "cancelled", error: "aborted", endedAt: nowFn() });
			onChange();
		}
		return state;
	}
	const release = (): void => {
		if (slot === undefined) return;
		const held = slot;
		slot = undefined;
		controller.release(held);
	};
	let workDir: string | undefined;
	/** The child's own TMP/TEMP/TMPDIR folder (agyChildEnv), separate from workDir so its files never count as agy writes. */
	let childTmp: string | undefined;
	const removeWorkDir = (): void => {
		for (const dir of [workDir, childTmp]) {
			if (dir === undefined) continue;
			try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
		}
		workDir = undefined;
		childTmp = undefined;
	};
	let runStarted = false;
	const notifyRunEnd = (): void => {
		if (!runStarted) return;
		runStarted = false;
		state.runStartedAt = undefined;
		state.runDeadlineAt = undefined;
		try { opts?.onRunEnd?.(); } catch { /* ignore */ }
	};
	try {
		Object.assign(state, { status: "running", error: undefined, limit: undefined, agyConversation: undefined, endedAt: undefined, output: "" });
		state.startedAt ??= nowFn();
		state.lastEventAt = nowFn();
		onChange();
		const inv = resolveAgyBin({ env: baseEnv, platform });
		if (!inv) return fail(AGY_NOT_FOUND, AGY_NOT_FOUND);
		const depth = opts?.codegraphOpts?.baseEnv ? taskDepth(baseEnv) : taskDepth();
		const spawnFn = opts?.spawnFn ?? spawn;
		// Requirement 4: a reviewer reads the repository it reviews.
		const repoRead = REPO_READ_TARGETS.has(spec.target);
		// A resume names one valid conversation id, checked before the /usage probe so a bad id never spends one.
		const conversation = opts?.conversation;
		if (conversation !== undefined && !validAgyConversationId(conversation)) return fail("agy resume rejected: invalid conversation id");
		// A write turn runs only in a real clone root (no link, no file); checked before the /usage probe so a bad root never spends one.
		const write = opts?.write;
		let writeDir: string | undefined;
		if (write) {
			try {
				writeDir = fs.realpathSync(write.cloneDir);
				if (writeDir !== write.cloneDir || !fs.lstatSync(writeDir).isDirectory()) return fail("agy write rejected: not a valid clone root");
			} catch { return fail("agy write rejected: cannot verify clone root"); }
		}
		// Requirement 5: every agy candidate checks its /usage group first; a skip never calls the model.
		// The probe starts the resolved binary itself: `spawnFn` is the seam of the model process only.
		const skip = await probeAgyUsage({ command: inv.command, prefix: inv.prefix, bin: inv.bin, modelName: name, settingsJson: AGY_SETTINGS_JSON, env: baseEnv, depth, platform });
		if (skip !== undefined) {
			const line = `agy ${name} skipped before it ran: ${skip}`;
			try { opts?.agyNote?.(line); } catch { /* ignore */ }
			return fail(line, line);
		}
		let runDir: string;
		if (writeDir !== undefined) {
			runDir = writeDir;
		} else if (repoRead) {
			try {
				runDir = fs.realpathSync(spec.cwd);
				if (!fs.statSync(runDir).isDirectory()) throw new Error("not a folder");
				fs.readdirSync(runDir);
			} catch {
				return fail("agy reviewer cannot read the repository folder it reviews; not run in an empty folder instead");
			}
		} else {
			workDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-agy-")));
			runDir = workDir;
		}
		let inputs: AgyInput[] = [];
		let inlineReads = "";
		try {
			const inputOpts = { baseCwd: spec.cwd, env: baseEnv, platform, explicit: agyExplicitMustRead(spec) };
			if (!write && !repoRead) inputs = copyAgyInputs(spec.mustRead ?? [], runDir, inputOpts);
			else inlineReads = agyInlineReadsText(spec.mustRead ?? [], inputOpts, repoRead);
		} catch (e) {
			const msg = (e as Error).message;
			return fail(
				msg.startsWith(AGY_SECRET_INPUT_BLOCKED) ||
					msg.startsWith(AGY_MISSING_INPUT) ||
					msg.startsWith(AGY_INLINE_CONTROL) ||
					msg.startsWith(AGY_INLINE_TOO_LARGE)
					? msg
					: `agy input copy failed: ${msg}`,
			);
		}
		// Checked again right before argv is built (R3): only a valid id ever reaches it, as one `--conversation` pair.
		if (conversation !== undefined && !validAgyConversationId(conversation)) return fail("agy resume rejected: invalid conversation id");
		const args = [...inv.prefix, ...(write ? agyWriteArgs : agyArgs)(name, spec.timeoutMs), ...(conversation !== undefined ? ["--conversation", conversation] : [])];
		const startedAt = nowFn();
		runStarted = true;
		state.runStartedAt = startedAt;
		state.runDeadlineAt = startedAt + spec.timeoutMs;
		try { opts?.onRunStart?.(startedAt, spec.timeoutMs); } catch { /* ignore */ }
		let proc: ChildProcess;
		try {
			childTmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "xiegent-agy-tmp-")));
			proc = spawnFn(inv.command, args, {
				cwd: runDir,
				shell: false,
				stdio: ["pipe", "pipe", "pipe"],
				detached: platform !== "win32",
				windowsHide: true,
				env: agyChildEnv(baseEnv, depth, { exe: [inv.command, inv.bin], tmp: childTmp, platform }),
			}) as ChildProcess;
		} catch (e) {
			notifyRunEnd();
			const code = (e as NodeJS.ErrnoException)?.code;
			return code === "ENOENT" ? fail(AGY_NOT_FOUND, AGY_NOT_FOUND) : fail(`agy failed to start: ${(e as Error).message}`);
		}
		const osPid = hasOsPid(proc, opts);
		if (proc.pid && osPid) { rpcGroupPids().add(proc.pid); ensureRpcGroupHooks(); }
		const killTree = (): void => {
			killRpcTree(proc.pid, { platform, kill: opts?.killFn, execFileFn: opts?.execFileFn, setTimer: setT, osPid });
			if (!proc.pid || opts?.spawnFn) { try { proc.kill("SIGTERM"); } catch { /* ignore */ } }
		};
		let killedBy: "abort" | "timeout" | undefined;
		let deadlinePassed = false;
		let stderr: string | undefined = "";
		let lastResult: Record<string, unknown> | undefined;
		// The conversation id of the init event, kept only when valid and the same in every init; any other id marks it unknown.
		let initConversation: string | undefined;
		let conversationBad = false;
		let badLines = 0;
		const review = REVIEW_TARGETS.has(spec.target);
		const answers = review ? new Map<number, string>() : undefined;
		const finishedSteps = new Set<number>();
		let sawResponse = false;
		let collectionOverflow = false;
		let collected = 0;
		// An answer step failed after the last finished answer: the review did not end on that answer.
		let erroredAfterAnswer = false;
		let lastAnswer: string | undefined;
		let spawnError: NodeJS.ErrnoException | undefined;
		const deadlineTimer = setT(() => { deadlinePassed = true; }, spec.timeoutMs);
		const killTimer = setT(() => { if (proc.exitCode === null) { killedBy ??= "timeout"; killTree(); } }, spec.timeoutMs + (opts?.agyGraceMs ?? AGY_KILL_GRACE_MS));
		const onAbort = (): void => { killedBy ??= "abort"; killTree(); };
		if (signal) signal.addEventListener("abort", onAbort, { once: true });
		const onEvent = (ev: any): void => {
			state.lastEventAt = nowFn();
			if (ev?.event === "result" && ev.result && typeof ev.result === "object") {
				lastResult = ev.result as Record<string, unknown>;
				return;
			}
			if (ev?.event === "init") {
				const id = ev.conversation_id;
				if (validAgyConversationId(id) && (initConversation === undefined || initConversation === id)) initConversation = id;
				else conversationBad = true;
				return;
			}
			const step = ev?.event === "step_update" ? ev.step_update : undefined;
			if (answers && step?.step_type === "agent_response") {
				// A step of another conversation (when this run knows its own) or without a usable index is not this answer, and
				// does not count as one: with no step of its own the report falls back to result.response.
				const own = conversation ?? initConversation;
				if ((own !== undefined && step.conversation_id != null && step.conversation_id !== own) || !Number.isSafeInteger(step.step_index)) return;
				sawResponse = true;
				const index = step.step_index;
				if (collectionOverflow) return;
				const delta = typeof step.text_delta === "string" ? step.text_delta : "";
				// A repeated empty DONE of a step that already finished leaves the answer it gave.
				if (step.state === "DONE" && finishedSteps.has(index) && !answers.has(index) && delta === "") return;
				const finishedFull = step.state === "DONE" && !finishedSteps.has(index) && finishedSteps.size >= AGY_ANSWER_STEPS_MAX;
				if (finishedFull || (!answers.has(index) && answers.size >= MAX_ITEMS_KEPT) || collected + delta.length > AGY_ANSWER_MAX) { collectionOverflow = true; answers.clear(); return; }
				collected += delta.length;
				// Whole text: the report is redacted first and capped after (cap keeps the head).
				const text = (answers.get(index) ?? "") + delta;
				if (step.state === "DONE") { lastAnswer = text; answers.delete(index); finishedSteps.add(index); erroredAfterAnswer = false; }
				else if (step.state === "ERROR") { answers.delete(index); erroredAfterAnswer = true; }
				else answers.set(index, text);
				return;
			}
			if (!step || step.step_type !== "tool" || step.state !== "DONE") return;
			const toolName = String(step.tool_name ?? step.tool_info?.name ?? "tool");
			const params = step.tool_info?.parameters ?? {};
			state.usage.toolCalls++;
			state.items.push({ type: "tool", name: redactText(toolName), args: maskSecrets(params) as Record<string, unknown> });
			if (state.items.length > MAX_ITEMS_KEPT) state.items.splice(0, state.items.length - MAX_ITEMS_KEPT);
			const ms = typeof step.duration_seconds === "number" ? step.duration_seconds * 1000 : 0;
			recordToolTiming((state.toolTiming ??= emptyToolTiming()), toolName, params, ms);
			onChange();
		};
		let buf = "";
		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		const onLine = (line: string): void => {
			if (!line.trim()) return;
			let ev: unknown;
			try {
				ev = JSON.parse(line);
			} catch {
				badLines++;
				return;
			}
			onEvent(ev);
		};
		const closed = new Promise<number>((resolve) => {
			proc.stdout?.on("data", (d) => {
				buf += typeof d === "string" ? d : stdoutDecoder.write(d);
				const lines = buf.split("\n");
				buf = lines.pop() ?? "";
				for (const l of lines) onLine(l);
			});
			proc.stderr?.on("data", (d) => { stderr = appendStderr(stderr, typeof d === "string" ? d : stderrDecoder.write(d)); });
			proc.on("error", (e) => {
				spawnError = e as NodeJS.ErrnoException;
				resolve(1);
			});
			proc.on("close", (c) => resolve(c ?? 1));
		});
		proc.stdin?.on("error", () => {});
		try {
			proc.stdin?.end(agyStdinLine(agyPromptText(spec, inputs, inlineReads, review && write ? AGY_REVIEW_FIX_NOTE : review || repoRead ? AGY_REVIEW_NO_COMMANDS : "")));
		} catch { /* the close handler reports it */ }
		if (signal?.aborted) onAbort();
		const exitCode = await closed;
		buf += stdoutDecoder.end();
		stderr = appendStderr(stderr, stderrDecoder.end());
		if (buf.trim()) onLine(buf);
		clearT(deadlineTimer);
		clearT(killTimer);
		if (signal) { try { signal.removeEventListener("abort", onAbort); } catch { /* ignore */ } }
		if (proc.pid) rpcGroupPids().delete(proc.pid);
		notifyRunEnd();
		const changes = workDir ? agyFolderChanges(workDir, inputs) : [];
		removeWorkDir();
		const result = lastResult;
		const usage = (result?.usage ?? {}) as Record<string, unknown>;
		const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
		const u = state.usage;
		u.input += num(usage.input_tokens);
		u.output += num(usage.output_tokens); // AgY already includes thinking tokens in output.
		u.cacheRead += num(usage.cache_read_tokens);
		if (result) u.turns += Math.max(1, num(result.num_turns));
		u.genMs = (u.genMs ?? 0) + num(result?.duration_seconds) * 1000;
		state.endedAt = nowFn();
		// The turn's conversation: the init id, when valid, never contradicted and the same as the result's (when it names one).
		const resultConversation = result?.conversation_id;
		const seenConversation =
			!conversationBad && initConversation !== undefined && (resultConversation === undefined || resultConversation === initConversation) ? initConversation : undefined;
		// A resume counts only when agy reports the very conversation it was asked to continue.
		const conversationMismatch = conversation !== undefined && seenConversation !== conversation;
		if (seenConversation !== undefined && !conversationMismatch) state.agyConversation = seenConversation;
		if (killedBy === "abort") {
			Object.assign(state, { status: "cancelled", error: "aborted" });
			if (!state.output) state.output = "(no output)";
			onChange();
			return state;
		}
		const changeLine = changes.length ? `${AGY_WROTE_FILES}: ${changes.join(", ")}` : undefined;
		if (changeLine) state.items.push({ type: "text", text: redactText(changeLine) });
		const response = typeof result?.response === "string" ? result.response : "";
		const success = result?.status === "SUCCESS" && response.trim() !== "" && killedBy === undefined && !changeLine;
		// A read-only reviewer answers with its last finished agent_response (agy's response also holds its progress notes),
		// and one with no PASS/FAIL first line there is no review: it fails so the retrier moves to the next reviewer.
		// A step still open or failed after the last finished answer means the review did not end on it: no verdict.
		const unfinished = collectionOverflow || (answers?.size ?? 0) > 0 || erroredAfterAnswer;
		const answer = review && sawResponse ? (unfinished ? "" : lastAnswer ?? "") : response;
		const denied = softDenyNotices(stderr);
		const actions = result?.denied_actions;
		// A write turn counts only with SUCCESS, no denied action, no denial notice and readable stderr; its partial edits stay
		// unadopted. It only blocks success here: timeout, missing agy and limit errors keep their own classification below.
		const writeDenied = !!write && (result?.status !== "SUCCESS" || (actions !== undefined && !(Array.isArray(actions) && actions.length === 0)) || denied.length > 0 || stderr === undefined);
		let noVerdict = false;
		let output = "";
		if (success && !writeDenied && !conversationMismatch) {
			let report = answer;
			if (denied.length) report += `\n\n${AGY_DENIED_HEADING}:\n${redactText(denied.join("\n")).slice(0, AGY_DENIED_MAX)}`;
			// Redact the whole report before capping it, so a secret across the cut is masked as a whole.
			output = cap(redactText(report));
			noVerdict = review && (!hasVerdictLine(answer) || (output !== answer && !hasVerdictLine(output)));
		}
		if (success && !writeDenied && !conversationMismatch && !noVerdict) {
			state.output = output;
			state.items.push({ type: "text", text: state.output });
			if (state.items.length > MAX_ITEMS_KEPT) state.items.splice(0, state.items.length - MAX_ITEMS_KEPT);
			state.status = "completed";
			onChange();
			return state;
		}
		// agy's own --print-timeout can end the run just before the deadline timer here: a timeout too, so no fallback (#17).
		const agyTimedOut =
			result?.finished_reason === "print_timeout" || AGY_PRINT_TIMEOUT_RE.test(String(result?.error ?? "")) || AGY_PRINT_TIMEOUT_RE.test(stderr ?? "");
		const missingConversation = conversation !== undefined && result?.status !== "SUCCESS" && /\bconversation\b[^\n]*\bnot found\b/i.test(String(result?.error ?? ""));
		let error: string;
		if (killedBy === "timeout" || agyTimedOut || (deadlinePassed && result?.status !== "SUCCESS")) error = `timed out after ${timeoutText(spec.timeoutMs)}`;
		else if (spawnError?.code === "ENOENT") error = AGY_NOT_FOUND;
		else if (changeLine) error = changeLine;
		else if (!result) error = badLines > 0 ? `agy ended without a result event (${badLines} unreadable line(s), exit code ${exitCode})` : `agy ended without a result event (exit code ${exitCode})`;
		else if (missingConversation)
			error = `${AGY_RESUME_FAILED}: CLI rejected conversation ${conversation} (${String(result.error)})`;
		else if (result.status !== "SUCCESS") error = `agy result ${String(result.status)}: ${typeof result.error === "string" && result.error ? result.error : "no error text"}`;
		else if (writeDenied) error = "cannot confirm success or permission approval";
		else if (conversationMismatch) error = `${AGY_RESUME_FAILED}: cannot confirm continuation of the same conversation (${conversation})`;
		else if (noVerdict) error = AGY_NO_VERDICT;
		else error = "agy finished without a text answer";
		// A review that ended or was cut off before its verdict: the retrier clears output before the next reviewer, and the item keeps what agy said for the lead.
		if (noVerdict) {
			state.output = output;
			if (output) {
				state.items.push({ type: "text", text: output });
				if (state.items.length > MAX_ITEMS_KEPT) state.items.splice(0, state.items.length - MAX_ITEMS_KEPT);
			}
		}
		if (writeDenied && error !== AGY_NOT_FOUND && !error.startsWith("timed out") && !error.startsWith(AGY_RESUME_FAILED)) error = `agy write rejected: ${error}`;
		const excerpt = stderrExcerpt(stderr);
		if (error !== AGY_NOT_FOUND && excerpt) error += `\nstderr: ${excerpt.slice(-1000)}`;
		if (error === AGY_NOT_FOUND) state.items.push({ type: "text", text: AGY_NOT_FOUND });
		const agyLimit =
			// A SUCCESS write turn denied by its tools is a refusal, never a usage limit read from its stderr.
			!missingConversation && killedBy === undefined && !agyTimedOut && !changeLine && spawnError?.code !== "ENOENT" && !(write && result?.status === "SUCCESS")
				? (limitKind(typeof result?.error === "string" ? result.error : undefined) ?? (state.usage.toolCalls === 0 ? limitKind(excerpt) : undefined))
				: undefined;
		Object.assign(state, { status: "error", error: redactText(error), ...(agyLimit ? { limit: agyLimit } : {}) });
		if (!state.output) state.output = "(no output)";
		onChange();
		return state;
	} finally {
		notifyRunEnd();
		removeWorkDir();
		release();
	}
}

/**
 * A pi child, or an agy child when the spec's model starts with `agy/` (a fallback entry in a pi chain reaches
 * agy through here). Same signature as runChild.
 */
export function runTaskChild(spec: ChildSpec, state: ChildState, maxConcurrent: number, signal: AbortSignal | undefined, onChange: () => void, opts?: AgyRunOpts): Promise<ChildState> {
	return isAgyModel(spec.model) ? runAgyChild(spec, state, maxConcurrent, signal, onChange, opts) : runChild(spec, state, maxConcurrent, signal, onChange, opts);
}

/**
 * Runs the `agy/` head of a model chain, moving to the next model once per failed agy attempt (E7); the first
 * non-agy model and the rest of the chain go to `runRest` (the pi retrier). A timeout or abort ends the task, and
 * a failure with no model left is the task's failure. A spec whose model is not agy goes to `runRest` unchanged.
 */
export async function runAgyChain(
	spec: ChildSpec,
	state: ChildState,
	signal: AbortSignal | undefined,
	onChange: () => void,
	runAgy: (spec: ChildSpec) => Promise<ChildState>,
	runRest: (spec: ChildSpec) => Promise<ChildState>,
): Promise<ChildState> {
	if (!isAgyModel(spec.model) || spec.limitRoute) return runRest(spec);
	let chain = [spec.model, ...(spec.fallback ?? [])].filter((m): m is string => typeof m === "string" && m !== "");
	while (isAgyModel(chain[0])) {
		await runAgy({ ...spec, model: chain[0], fallback: chain.slice(1) });
		if (state.status !== "error" || signal?.aborted || state.error?.startsWith("timed out")) return state;
		const rest = chain.slice(1);
		if (rest.length === 0) return state;
		state.failures++;
		const firstLine = (state.error ?? "error").split("\n")[0];
		state.items.push({ type: "text", text: `attempt ${state.failures} failed (agy; switching to ${maskModel(rest[0])}): ${firstLine}` });
		Object.assign(state, { status: "queued", error: undefined, limit: undefined, endedAt: undefined, output: "" });
		state.model = maskModel(rest[0]);
		chain = rest;
		onChange();
	}
	return runRest({ ...spec, model: chain[0], fallback: chain.slice(1) });
}
