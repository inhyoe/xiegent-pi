/**
 * Push path and single-path overlay commit for the portable env private memory repo
 * (docs/specs/2026-11-23-portable-env-design.md, R2 and R8).
 *
 * Every push first runs checkRemote(op: "push"), then validates every path in the push
 * range (`origin/main..HEAD`, or all tracked files when remote has no `main`) with
 * isSecretPath, scanFile/scanSecrets, checkSymlinkEscape, and checkMcpEnvLiterals for
 * `overlay/mcp.json`. On non-fast-forward rejection, runs the injected pullAndMerge once
 * and retries once. All user notices pass through noteOnce(sessionKey, kind).
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import { type CommitOverlayPath, noteOnce } from "../shared/portable-env.ts";
import {
	checkMcpEnvLiterals,
	checkSymlinkEscape,
	formatBlockReason,
	scanFile,
	scanSecrets,
	validateSafeText,
} from "../shared/secret-scan.ts";
import { checkRemote } from "./remote-guard.ts";
import { isSecretPath } from "./secret-paths.ts";
import { acquireLock, GIT_IDENTITY, git, gitAsync, gitTimeoutForArgs, releaseLock, runGitSyncText, settleGitTimeoutCleanups, waitForWriteTurn } from "./store.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_PUSH_TIMEOUT_MS = 15_000;
const MAX_SCAN_BYTES = 10 * 1024 * 1024;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

export interface PushMemoryOptions {
	agentDir: string;
	sessionKey: string;
	ghIsPrivate?: (normalizedRemote: string) => Promise<boolean | undefined>;
	pullAndMerge?: (home: string) => Promise<boolean>;
	timeoutMs?: number;
}

export interface PushMemoryResult {
	status: "local-only" | "pushed" | "up-to-date" | "blocked" | "offline" | "failed";
	notice?: string;
}

export interface CommitOverlayPathOptions extends PushMemoryOptions {
	home: string;
	lockWaitMs?: number;
}

type CandidateCheck =
	| { kind: "ready" }
	| { kind: "up-to-date" }
	| { kind: "blocked"; relPath: string; rule: string };

interface TreeEntry {
	mode: string;
	type: string;
	sha: string;
}

function gitRaw(home: string, args: string[], maxBuffer = GIT_MAX_BUFFER): string {
	return runGitSyncText([...GIT_IDENTITY, ...args], {
		cwd: home,
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer,
		timeout: gitTimeoutForArgs(args),
		env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0" },
	});
}

function tryRevParse(home: string, ref: string): boolean {
	try {
		git(home, ["rev-parse", "--verify", "--quiet", ref]);
		return true;
	} catch {
		return false;
	}
}

function readHeadTree(home: string): Map<string, TreeEntry> {
	const map = new Map<string, TreeEntry>();
	const raw = gitRaw(home, ["-c", "core.quotePath=false", "ls-tree", "-r", "-z", "HEAD"]);
	for (const rec of raw.split("\0")) {
		if (!rec) continue;
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const header = rec.slice(0, tab).split(" ");
		if (header.length < 3) continue;
		const relPath = rec.slice(tab + 1);
		map.set(relPath, { mode: header[0], type: header[1], sha: header[2] });
	}
	return map;
}

function symlinkTargetEscapes(home: string, relPath: string, targetText: string): boolean {
	const trimmed = targetText.replace(/\r?\n$/, "");
	if (!trimmed || path.isAbsolute(trimmed)) return true;
	try {
		const root = fs.realpathSync(home);
		const parent = path.dirname(path.resolve(root, relPath));
		const resolved = path.resolve(parent, trimmed);
		const rel = path.relative(root, resolved);
		return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
	} catch {
		return true;
	}
}

function checkRelPathAndSymlink(home: string, relPath: string): { relPath: string; rule: string } | undefined {
	if (!validateSafeText(relPath)) return { relPath, rule: "unsafe-path" };
	const pathRule = isSecretPath(relPath);
	if (pathRule) return { relPath, rule: pathRule };
	const escaping = checkSymlinkEscape(home, [relPath]);
	if (escaping.length > 0) return { relPath, rule: "symlink-escape" };
	return undefined;
}

function checkGitObjectSafety(
	home: string,
	relPath: string,
	mode: string,
	type: string,
	sha: string,
	seen: Set<string>,
): { relPath: string; rule: string } | undefined {
	const key = `${mode}:${sha}:${relPath}`;
	if (seen.has(key)) return undefined;
	seen.add(key);

	if (type !== "blob" || mode === "160000") {
		return { relPath, rule: "unsupported-git-object" };
	}

	const sizeRaw = gitRaw(home, ["cat-file", "-s", sha], 64 * 1024).trim();
	const size = Number.parseInt(sizeRaw, 10);
	if (!Number.isFinite(size) || size > MAX_SCAN_BYTES) {
		return { relPath, rule: "too-large" };
	}

	const blobText = gitRaw(home, ["cat-file", "blob", sha], MAX_SCAN_BYTES + 1024 * 1024);
	if (mode === "120000") {
		if (symlinkTargetEscapes(home, relPath, blobText)) {
			return { relPath, rule: "symlink-escape" };
		}
		return undefined;
	}

	const scan = scanSecrets(blobText);
	if (scan.found) {
		return { relPath, rule: scan.rules[0] ?? "secret" };
	}
	if (relPath.toLowerCase() === "overlay/mcp.json") {
		const mcp = checkMcpEnvLiterals(blobText);
		if (!mcp.ok) {
			return { relPath, rule: "mcp-env-literal" };
		}
	}
	return undefined;
}

function checkWorkingTreeFileIfPresent(home: string, relPath: string): { relPath: string; rule: string } | undefined {
	const absPath = path.join(home, relPath);
	let stat: fs.Stats;
	try {
		stat = fs.lstatSync(absPath);
	} catch (err: unknown) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
		return { relPath, rule: "scan-error" };
	}
	if (stat.isDirectory()) return undefined;
	const escaping = checkSymlinkEscape(home, [relPath]);
	if (escaping.length > 0) return { relPath, rule: "symlink-escape" };
	const fileScan = scanFile(absPath);
	if (fileScan.found) {
		return { relPath, rule: fileScan.rules[0] ?? "secret" };
	}
	if (relPath.toLowerCase() === "overlay/mcp.json") {
		try {
			const mcp = checkMcpEnvLiterals(fs.readFileSync(absPath, "utf8"));
			if (!mcp.ok) return { relPath, rule: "mcp-env-literal" };
		} catch {
			return { relPath, rule: "scan-error" };
		}
	}
	return undefined;
}

function checkPushCandidates(home: string): CandidateCheck {
	if (!tryRevParse(home, "HEAD")) return { kind: "up-to-date" };
	const headTree = readHeadTree(home);
	const seenObjects = new Set<string>();

	if (tryRevParse(home, "refs/remotes/origin/main")) {
		const count = git(home, ["rev-list", "--count", "refs/remotes/origin/main..HEAD"]);
		if (count === "0") return { kind: "up-to-date" };

		const shas = git(home, ["rev-list", "refs/remotes/origin/main..HEAD"]).split(/\r?\n/).filter(Boolean);
		const headPaths = new Set<string>();
		for (const sha of shas) {
			const raw = gitRaw(home, ["-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--no-renames", "-m", "-r", "-z", "--root", sha]);
			const parts = raw.split("\0");
			for (let i = 0; i + 1 < parts.length; i += 2) {
				const meta = parts[i];
				const relPath = parts[i + 1];
				if (!meta) break;
				const match = meta.match(/^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/);
				if (!match) continue;
				const newMode = match[2];
				const newSha = match[4];
				const status = match[5];
				if (status === "D") continue;

				const pathHit = checkRelPathAndSymlink(home, relPath);
				if (pathHit) return { kind: "blocked", ...pathHit };

				const objHit = checkGitObjectSafety(home, relPath, newMode, "blob", newSha, seenObjects);
				if (objHit) return { kind: "blocked", ...objHit };

				headPaths.add(relPath);
			}
		}

		for (const relPath of headPaths) {
			if (!headTree.has(relPath)) continue;
			const wtHit = checkWorkingTreeFileIfPresent(home, relPath);
			if (wtHit) return { kind: "blocked", ...wtHit };
		}
		return { kind: "ready" };
	}

	for (const [relPath, entry] of headTree) {
		const pathHit = checkRelPathAndSymlink(home, relPath);
		if (pathHit) return { kind: "blocked", ...pathHit };

		const objHit = checkGitObjectSafety(home, relPath, entry.mode, entry.type, entry.sha, seenObjects);
		if (objHit) return { kind: "blocked", ...objHit };

		const wtHit = checkWorkingTreeFileIfPresent(home, relPath);
		if (wtHit) return { kind: "blocked", ...wtHit };
	}
	return { kind: "ready" };
}

type RawPushOutcome =
	| { kind: "pushed" }
	| { kind: "up-to-date" }
	| { kind: "non-fast-forward" }
	| { kind: "offline" }
	| { kind: "failed" };

async function runGitPush(home: string, timeoutMs: number): Promise<RawPushOutcome> {
	try {
		const { stderr } = await execFileAsync("git", [...GIT_IDENTITY, "push", "--", "origin", "HEAD:main"], {
			cwd: home,
			timeout: timeoutMs,
			windowsHide: true,
			encoding: "utf8",
			maxBuffer: GIT_MAX_BUFFER,
			env: { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C", LANGUAGE: "C" },
		});
		if (/everything up-to-date/i.test(stderr)) return { kind: "up-to-date" };
		return { kind: "pushed" };
	} catch (err: unknown) {
		const e = err as { killed?: boolean; code?: string | number; stderr?: unknown; message?: string };
		const stderr = typeof e.stderr === "string" ? e.stderr : String(e.message ?? "");
		if (/non-fast-forward|fetch first|tip of your current branch is behind|remote contains work/i.test(stderr)) {
			return { kind: "non-fast-forward" };
		}
		if (
			e.killed === true ||
			e.code === "ETIMEDOUT" ||
			/does not appear to be a git repository|Could not read from remote repository|Could not resolve host|Failed to connect|Connection timed out|Connection refused|Network is unreachable|Temporary failure|Unable to access|Timed out/i.test(
				stderr,
			)
		) {
			return { kind: "offline" };
		}
		return { kind: "failed" };
	}
}

function onceNotice(sessionKey: string, kind: string, message: string): string | undefined {
	return noteOnce(sessionKey, kind) ? message : undefined;
}

/**
 * Validates the remote and pre-push candidate files, then runs `git push -- origin HEAD:main`.
 * Handles non-fast-forward once via `pullAndMerge` + one retry, and suppresses duplicate notices
 * per kind per session using `noteOnce`.
 */
export async function pushMemory(home: string, opts: PushMemoryOptions): Promise<PushMemoryResult> {
	const guard = await checkRemote(home, {
		agentDir: opts.agentDir,
		op: "push",
		ghIsPrivate: opts.ghIsPrivate,
	});
	if (!guard.ok) {
		if (guard.localOnly) return { status: "local-only" };
		return {
			status: "blocked",
			notice: onceNotice(opts.sessionKey, "push-blocked-remote", `xiegent-memory: ${guard.reason}`),
		};
	}

	let check: CandidateCheck;
	try {
		check = checkPushCandidates(home);
	} catch {
		return {
			status: "failed",
			notice: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: failed to inspect commits before push"),
		};
	}
	if (check.kind === "up-to-date") return { status: "up-to-date" };
	if (check.kind === "blocked") {
		const reason = formatBlockReason(check.relPath, check.rule);
		return {
			status: "blocked",
			notice: onceNotice(opts.sessionKey, "push-blocked-secret", `xiegent-memory: ${reason}`),
		};
	}

	const timeoutMs = opts.timeoutMs ?? DEFAULT_PUSH_TIMEOUT_MS;
	let pushRes = await runGitPush(home, timeoutMs);

	if (pushRes.kind === "non-fast-forward") {
		if (!opts.pullAndMerge) {
			return {
				status: "failed",
				notice: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: push rejected (non-fast-forward); local commits kept"),
			};
		}
		let merged = false;
		try {
			merged = await opts.pullAndMerge(home);
		} catch {
			merged = false;
		}
		if (!merged) {
			return {
				status: "failed",
				notice: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: pull-and-merge failed before push retry; local commits kept"),
			};
		}

		try {
			check = checkPushCandidates(home);
		} catch {
			return {
				status: "failed",
				notice: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: failed to inspect commits after merge"),
			};
		}
		if (check.kind === "up-to-date") return { status: "up-to-date" };
		if (check.kind === "blocked") {
			const reason = formatBlockReason(check.relPath, check.rule);
			return {
				status: "blocked",
				notice: onceNotice(opts.sessionKey, "push-blocked-secret", `xiegent-memory: ${reason}`),
			};
		}
		pushRes = await runGitPush(home, timeoutMs);
	}

	if (pushRes.kind === "pushed") return { status: "pushed" };
	if (pushRes.kind === "up-to-date") return { status: "up-to-date" };
	if (pushRes.kind === "offline") {
		return {
			status: "offline",
			notice: onceNotice(
				opts.sessionKey,
				"push-offline",
				"xiegent-memory: remote unreachable (offline); local commits saved and will push later",
			),
		};
	}
	return {
		status: "failed",
		notice: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: push failed; local commits saved and will retry later"),
	};
}

function isValidOverlayRelPath(relPath: string): boolean {
	if (!validateSafeText(relPath)) return false;
	if (relPath.includes("\\")) return false;
	if (!relPath.startsWith("overlay/") || relPath.length <= "overlay/".length || relPath.endsWith("/")) return false;
	if (relPath.includes("..")) return false;
	const segments = relPath.split("/");
	return !segments.some((seg) => seg === "" || seg === "." || seg === "..");
}

function checkOverlayFileSafety(home: string, relPath: string): string | undefined {
	const pathRule = isSecretPath(relPath);
	if (pathRule) return formatBlockReason(relPath, pathRule);
	if (checkSymlinkEscape(home, [relPath]).length > 0) {
		return formatBlockReason(relPath, "symlink-escape");
	}
	const absPath = path.join(home, relPath);
	const scan = scanFile(absPath);
	if (scan.found) return formatBlockReason(relPath, scan.rules[0] ?? "secret");
	if (relPath.toLowerCase() === "overlay/mcp.json") {
		try {
			const mcp = checkMcpEnvLiterals(fs.readFileSync(absPath, "utf8"));
			if (!mcp.ok) return formatBlockReason(relPath, "mcp-env-literal");
		} catch {
			return formatBlockReason(relPath, "scan-error");
		}
	}
	return undefined;
}

/**
 * Returns a `CommitOverlayPath` callback that validates a single `overlay/...` path,
 * checks remote safety (R8.7), runs R8 path/symlink/secret/mcp checks, commits only
 * that path under the store lock using the literal `git` runner, releases the lock,
 * and pushes via `pushMemory`.
 */
export function createCommitOverlayPath(opts: CommitOverlayPathOptions): CommitOverlayPath {
	return async (relPath: string, message: string): Promise<{ committed: boolean; pushed: boolean; reason?: string }> => {
		if (!isValidOverlayRelPath(relPath)) {
			return { committed: false, pushed: false, reason: formatBlockReason(relPath, "invalid-overlay-path") };
		}
		if (!validateSafeText(message) || message.trim().length === 0) {
			return { committed: false, pushed: false, reason: formatBlockReason(relPath, "invalid-commit-message") };
		}

		let committed = false;
		let endTurn: (() => void) | undefined;
		try {
			endTurn = await waitForWriteTurn(opts.home);
			const remoteGuard = await checkRemote(opts.home, {
				agentDir: opts.agentDir,
				op: "pull",
			});
			if (!remoteGuard.ok && !remoteGuard.localOnly) {
				return { committed: false, pushed: false, reason: remoteGuard.reason };
			}

			const preCheckReason = checkOverlayFileSafety(opts.home, relPath);
			if (preCheckReason) {
				return { committed: false, pushed: false, reason: preCheckReason };
			}
			const lock = await acquireLock(opts.home, opts.lockWaitMs);
			try {
				const lockCheckReason = checkOverlayFileSafety(opts.home, relPath);
				if (lockCheckReason) {
					return { committed: false, pushed: false, reason: lockCheckReason };
				}
				await gitAsync(opts.home, ["add", "--", relPath]);
				const staged = (await gitAsync(opts.home, ["diff", "--cached", "--name-only", "-z", "--no-renames", "--", relPath]))
					.split("\0")
					.filter(Boolean);
				if (staged.length > 0) {
					await gitAsync(opts.home, ["commit", "-qm", message, "--", relPath]);
					committed = true;
				}
			} catch (err: unknown) {
				await settleGitTimeoutCleanups();
				try {
					await gitAsync(opts.home, ["reset", "-q", "HEAD", "--", relPath]);
				} catch {
					/* best-effort unstage */
				}
				const msg = err instanceof Error ? err.message : String(err);
				return { committed: false, pushed: false, reason: validateSafeText(msg, 200) ? msg : "git commit failed" };
			} finally {
				await settleGitTimeoutCleanups();
				releaseLock(opts.home, lock.token);
			}
		} catch (err: unknown) {
			const msg = err instanceof Error ? err.message : String(err);
			return { committed: false, pushed: false, reason: validateSafeText(msg, 200) ? msg : "lock failed" };
		} finally {
			endTurn?.();
		}

		const pushRes = await pushMemory(opts.home, {
			agentDir: opts.agentDir,
			sessionKey: opts.sessionKey,
			ghIsPrivate: opts.ghIsPrivate,
			pullAndMerge: opts.pullAndMerge,
			timeoutMs: opts.timeoutMs,
		});
		const pushed = pushRes.status === "pushed";
		return {
			committed,
			pushed,
			reason: pushed ? undefined : (pushRes.notice ?? pushRes.status),
		};
	};
}
