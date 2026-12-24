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
import { setImmediate as yieldToLoop } from "node:timers/promises";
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
import { acquireLock, GIT_IDENTITY, gitAsync, gitTimeoutForArgs, releaseLock, runGitAsyncText, settleGitTimeoutCleanups, waitForWriteTurn } from "./store.ts";

const execFileAsync = promisify(execFile);

const DEFAULT_PUSH_TIMEOUT_MS = 15_000;
const MAX_SCAN_BYTES = 10 * 1024 * 1024;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

interface PushMemoryOptions {
	agentDir: string;
	sessionKey: string;
	ghIsPrivate?: (normalizedRemote: string) => Promise<boolean | undefined>;
	pullAndMerge?: (home: string) => Promise<boolean>;
	timeoutMs?: number;
}

interface PushMemoryResult {
	status: "local-only" | "pushed" | "up-to-date" | "blocked" | "offline" | "failed";
	notice?: string;
}

interface CommitOverlayPathOptions extends PushMemoryOptions {
	home: string;
	lockWaitMs?: number;
}

type CandidateCheck =
	| { kind: "ready"; commit: string }
	| { kind: "up-to-date" }
	| { kind: "blocked"; relPath: string; rule: string };

interface TreeEntry {
	mode: string;
	type: string;
	sha: string;
}

// The scan reads the objects a push sends: a push ignores `git replace` refs, so the scan must too.
const GIT_ENV = { ...process.env, GIT_LITERAL_PATHSPECS: "1", GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1" };

// Every git call of the pre-push scan is asynchronous: a push runs in the background during a turn, and a first
// push of a few hundred files spent seconds in synchronous spawns.
function gitRaw(home: string, args: string[], maxBuffer = GIT_MAX_BUFFER): Promise<string> {
	return runGitAsyncText([...GIT_IDENTITY, ...args], {
		cwd: home,
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer,
		timeout: gitTimeoutForArgs(args),
		env: GIT_ENV,
	});
}

async function resolveCommit(home: string, ref: string): Promise<string | undefined> {
	try {
		return (await gitRaw(home, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).trim() || undefined;
	} catch {
		return undefined;
	}
}

/** `git cat-file <mode>` fed every sha on stdin: one process for all objects. */
async function catFileBatch(home: string, mode: "--batch-check" | "--batch", shas: string[], maxBuffer: number): Promise<Buffer> {
	const run = execFileAsync("git", [...GIT_IDENTITY, "cat-file", mode], {
		cwd: home,
		encoding: "buffer",
		maxBuffer,
		timeout: gitTimeoutForArgs(["cat-file"]),
		windowsHide: true,
		env: GIT_ENV,
	});
	run.child.stdin?.on("error", () => {
		/* git ended before it read the whole list: its exit code tells */
	});
	run.child.stdin?.end(`${shas.join("\n")}\n`);
	return (await run).stdout;
}

/**
 * Size of every object and the text of every blob up to MAX_SCAN_BYTES: one `--batch-check` for the sizes, then
 * one `--batch` for the objects that fit, so an oversized object is refused without being read. A missing or
 * unexpected object throws (the push fails closed).
 */
async function readObjects(home: string, shas: string[]): Promise<Map<string, { size: number; text?: string }>> {
	const objects = new Map<string, { size: number; text?: string }>();
	const unique = [...new Set(shas)];
	if (unique.length === 0) return objects;
	const checks = (await catFileBatch(home, "--batch-check", unique, GIT_MAX_BUFFER)).toString("latin1").split("\n");
	const fit: string[] = [];
	let total = 0;
	unique.forEach((sha, i) => {
		const m = /^([0-9a-f]+) [a-z]+ (\d+)$/.exec(checks[i] ?? "");
		if (!m || m[1] !== sha) throw new Error("xiegent-memory: git cat-file --batch-check: unexpected output");
		const size = Number(m[2]);
		objects.set(sha, { size });
		if (size <= MAX_SCAN_BYTES) {
			fit.push(sha);
			total += size + 128;
		}
	});
	if (fit.length === 0) return objects;
	const out = await catFileBatch(home, "--batch", fit, total + 1024 * 1024);
	let at = 0;
	for (const sha of fit) {
		const nl = out.indexOf(0x0a, at);
		const size = objects.get(sha)?.size ?? 0;
		// The header must be the one the sizes came from, or every later text would be read at a wrong offset.
		if (nl < 0 || !new RegExp(`^${sha} [a-z]+ ${size}$`).test(out.toString("latin1", at, nl))) {
			throw new Error("xiegent-memory: git cat-file --batch: unexpected output");
		}
		at = nl + 1;
		objects.set(sha, { size, text: out.subarray(at, at + size).toString("utf8") });
		at += size + 1; // the batch protocol puts one newline after each object's data
	}
	if (at !== out.length) throw new Error("xiegent-memory: git cat-file --batch: unexpected output");
	return objects;
}

async function readHeadTree(home: string, commit: string): Promise<Map<string, TreeEntry>> {
	const map = new Map<string, TreeEntry>();
	const raw = await gitRaw(home, ["-c", "core.quotePath=false", "ls-tree", "-r", "-z", commit]);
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

/** True for an entry whose object is read and scanned (checkGitObjectSafety refuses every other one unread). */
function isScannedObject(mode: string, type: string): boolean {
	return type === "blob" && mode !== "160000";
}

function checkGitObjectSafety(
	home: string,
	relPath: string,
	mode: string,
	type: string,
	sha: string,
	seen: Set<string>,
	objects: Map<string, { size: number; text?: string }>,
): { relPath: string; rule: string } | undefined {
	const key = `${mode}:${sha}:${relPath}`;
	if (seen.has(key)) return undefined;
	seen.add(key);

	if (!isScannedObject(mode, type)) {
		return { relPath, rule: "unsupported-git-object" };
	}

	const object = objects.get(sha);
	if (!object) throw new Error("xiegent-memory: object not read before the push scan");
	if (object.text === undefined) {
		return { relPath, rule: "too-large" };
	}

	const blobText = object.text;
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

async function checkPushCandidates(home: string): Promise<CandidateCheck> {
	// One commit id for the whole scan and the push: a commit that lands while the scan yields is not pushed unscanned.
	// It stays local until the push its own commit schedules (store.ts afterMemoryCommit) or `ahead` at the next start.
	const head = await resolveCommit(home, "HEAD");
	if (head === undefined) return { kind: "up-to-date" };
	const headTree = await readHeadTree(home, head);
	const seenObjects = new Set<string>();

	const remote = await resolveCommit(home, "refs/remotes/origin/main");
	if (remote !== undefined) {
		const count = (await gitRaw(home, ["rev-list", "--count", `${remote}..${head}`])).trim();
		if (count === "0") return { kind: "up-to-date" };

		const shas = (await gitRaw(home, ["rev-list", `${remote}..${head}`])).split(/\r?\n/).filter(Boolean);
		const changes: Array<{ relPath: string; mode: string; sha: string }> = [];
		for (const sha of shas) {
			const raw = await gitRaw(home, ["-c", "core.quotePath=false", "diff-tree", "--no-commit-id", "--no-renames", "-m", "-r", "-z", "--root", sha]);
			const parts = raw.split("\0");
			for (let i = 0; i + 1 < parts.length; i += 2) {
				const meta = parts[i];
				const relPath = parts[i + 1];
				if (!meta) break;
				const match = meta.match(/^:(\d+) (\d+) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])/);
				if (!match) continue;
				if (match[5] === "D") continue;
				changes.push({ relPath, mode: match[2], sha: match[4] });
			}
		}
		const objects = await readObjects(home, changes.filter((c) => isScannedObject(c.mode, "blob")).map((c) => c.sha));

		const headPaths = new Set<string>();
		for (const { relPath, mode, sha } of changes) {
			await yieldToLoop();
			const pathHit = checkRelPathAndSymlink(home, relPath);
			if (pathHit) return { kind: "blocked", ...pathHit };

			const objHit = checkGitObjectSafety(home, relPath, mode, "blob", sha, seenObjects, objects);
			if (objHit) return { kind: "blocked", ...objHit };

			headPaths.add(relPath);
		}

		for (const relPath of headPaths) {
			if (!headTree.has(relPath)) continue;
			await yieldToLoop();
			const wtHit = checkWorkingTreeFileIfPresent(home, relPath);
			if (wtHit) return { kind: "blocked", ...wtHit };
		}
		return { kind: "ready", commit: head };
	}

	const objects = await readObjects(home, [...headTree.values()].filter((e) => isScannedObject(e.mode, e.type)).map((e) => e.sha));
	for (const [relPath, entry] of headTree) {
		await yieldToLoop();
		const pathHit = checkRelPathAndSymlink(home, relPath);
		if (pathHit) return { kind: "blocked", ...pathHit };

		const objHit = checkGitObjectSafety(home, relPath, entry.mode, entry.type, entry.sha, seenObjects, objects);
		if (objHit) return { kind: "blocked", ...objHit };

		const wtHit = checkWorkingTreeFileIfPresent(home, relPath);
		if (wtHit) return { kind: "blocked", ...wtHit };
	}
	return { kind: "ready", commit: head };
}

type RawPushOutcome =
	| { kind: "pushed" }
	| { kind: "up-to-date" }
	| { kind: "non-fast-forward" }
	| { kind: "offline" }
	| { kind: "failed" };

async function runGitPush(home: string, timeoutMs: number, commit: string): Promise<RawPushOutcome> {
	try {
		// The scanned commit id, not HEAD; a full ref name because a bare `main` fails when the remote has none yet.
		const { stderr } = await execFileAsync("git", [...GIT_IDENTITY, "push", "--", "origin", `${commit}:refs/heads/main`], {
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
 * Validates the remote and pre-push candidate files, then runs `git push -- origin <scanned commit>:refs/heads/main`.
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
		check = await checkPushCandidates(home);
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
	let pushRes = await runGitPush(home, timeoutMs, check.commit);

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

		try {
			check = await checkPushCandidates(home);
		} catch {
			return {
				status: "failed",
				notice: merged
					? onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: failed to inspect commits after merge")
					: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: pull-and-merge failed before push retry; local commits kept"),
			};
		}
		// The pull fetched even when it could not merge (another session of this home holding the lock): when that
		// session already pushed every local commit, nothing failed.
		if (check.kind === "up-to-date") return { status: "up-to-date" };
		if (!merged) {
			return {
				status: "failed",
				notice: onceNotice(opts.sessionKey, "push-failed", "xiegent-memory: pull-and-merge failed before push retry; local commits kept"),
			};
		}
		if (check.kind === "blocked") {
			const reason = formatBlockReason(check.relPath, check.rule);
			return {
				status: "blocked",
				notice: onceNotice(opts.sessionKey, "push-blocked-secret", `xiegent-memory: ${reason}`),
			};
		}
		pushRes = await runGitPush(home, timeoutMs, check.commit);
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
