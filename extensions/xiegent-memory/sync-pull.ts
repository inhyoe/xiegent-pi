/**
 * Session-start memory pull & conflict resolution (docs/specs/2026-11-23-portable-env-design.md, R2).
 *
 * Non-blocking: checks remote safety, fetches origin without the store lock (a memory write must not wait for the
 * network), then only when origin/main is not already in HEAD acquires the store lock with waitMs=0, checks again
 * under it, and fast-forwards or merges origin/main, post-processes rules.md (dedup within sections, warn
 * once over SCOPE_CAP without truncating), merges overlay/env-lock.json via injected 3-way
 * merger, and preserves local stage-2 copies for other conflicts before completing the merge.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { noteOnce } from "../shared/portable-env.ts";
import { checkSymlinkEscape, formatBlockReason, scanSecrets, validateSafeText } from "../shared/secret-scan.ts";
import {
	acquireLock,
	GIT_READ_TIMEOUT_MS,
	gitTimeoutForArgs,
	lockPath,
	markPullHoldingLock,
	releaseLock,
	rulesTextBytes,
	runGitAsyncText,
	runGitSyncBuffer,
	runGitSyncText,
	scanRules,
	SCOPE_CAP,
} from "./store.ts";

const GIT_NAME = "xiegent-memory";
const GIT_EMAIL = "xiegent-memory@localhost";
const GIT_IDENTITY = ["-c", `user.name=${GIT_NAME}`, "-c", `user.email=${GIT_EMAIL}`, "-c", "commit.gpgsign=false"];
const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

type RemoteCheckResult = { ok: true } | { ok: false; reason: string; localOnly?: true };

type LockMergeResult = { ok: true; text: string } | { ok: false };

export interface PullMemoryOptions {
	sessionKey: string;
	checkRemote: (home: string, op: "pull") => Promise<RemoteCheckResult>;
	mergeLock?: (baseText: string, oursText: string, theirsText: string) => LockMergeResult;
	hostname?: () => string;
	now?: () => Date;
	timeoutMs?: number;
}

type PullStatus =
	| "local-only"
	| "blocked"
	| "skipped-locked"
	| "skipped-dirty"
	| "offline"
	| "up-to-date"
	| "fast-forward"
	| "merged";

interface PullResult {
	status: PullStatus;
	notice?: string;
	keptCopies: string[];
	/** Set after an up-to-date or merged pull when HEAD has commits origin/main lacks: the caller pushes them. */
	ahead?: true;
}

class PullBlockedError extends Error {
	kind: string;
	noticeLine: string;
	constructor(kind: string, noticeLine: string) {
		super(noticeLine);
		this.kind = kind;
		this.noticeLine = noticeLine;
	}
}

function sanitizeOneLine(s: string, maxLen = 200): string {
	// eslint-disable-next-line no-control-regex
	const clean = s.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
	return clean.length > maxLen ? `${clean.slice(0, maxLen - 3)}...` : clean;
}

function isLockHeldError(home: string, err: unknown): boolean {
	if (err instanceof Error && err.message.startsWith("xiegent-memory: the memory store is locked")) {
		return true;
	}
	return fs.existsSync(lockPath(home));
}

function gitEnv(): NodeJS.ProcessEnv {
	return {
		...process.env,
		GIT_AUTHOR_NAME: GIT_NAME,
		GIT_AUTHOR_EMAIL: GIT_EMAIL,
		GIT_COMMITTER_NAME: GIT_NAME,
		GIT_COMMITTER_EMAIL: GIT_EMAIL,
		GIT_TERMINAL_PROMPT: "0",
		GIT_LITERAL_PATHSPECS: "1",
		// English messages: the fetch failure is classified by its text.
		LC_ALL: "C",
		LANGUAGE: "C",
	};
}

function gitText(home: string, args: string[], timeoutMs?: number): string {
	return runGitSyncText([...GIT_IDENTITY, ...args], {
		cwd: home,
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: GIT_MAX_BUFFER,
		timeout: timeoutMs ?? gitTimeoutForArgs(args),
		env: gitEnv(),
	});
}

/**
 * gitStatus() for the network `fetch`, without blocking the event loop: the synchronous fetch at every
 * session start froze the whole UI for the network round trip (2.5 s measured, up to the 10 s timeout).
 * runGitAsyncText is runGitSyncText's asynchronous twin (#122): same arguments, environment, output limit,
 * timeout, process-group kill and timeout cleanup, and the same error.
 */
async function gitStatusAsync(home: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
	try {
		const stdout = await runGitAsyncText([...GIT_IDENTITY, ...args], {
			cwd: home,
			stdio: ["ignore", "pipe", "pipe"],
			maxBuffer: GIT_MAX_BUFFER,
			timeout: timeoutMs,
			env: gitEnv(),
		});
		return { ok: true, stdout, stderr: "" };
	} catch (err: unknown) {
		const e = err as { stdout?: unknown; stderr?: unknown };
		return {
			ok: false,
			stdout: typeof e?.stdout === "string" ? e.stdout : Buffer.isBuffer(e?.stdout) ? e.stdout.toString("utf8") : "",
			stderr: typeof e?.stderr === "string" ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString("utf8") : "",
		};
	}
}

function gitStatus(home: string, args: string[], timeoutMs?: number): { ok: boolean; stdout: string; stderr: string } {
	try {
		const stdout = gitText(home, args, timeoutMs);
		return { ok: true, stdout, stderr: "" };
	} catch (err: unknown) {
		const e = err as { stdout?: unknown; stderr?: unknown };
		return {
			ok: false,
			stdout: typeof e?.stdout === "string" ? e.stdout : Buffer.isBuffer(e?.stdout) ? e.stdout.toString("utf8") : "",
			stderr: typeof e?.stderr === "string" ? e.stderr : Buffer.isBuffer(e?.stderr) ? e.stderr.toString("utf8") : "",
		};
	}
}

function refExists(home: string, ref: string): boolean {
	return gitStatus(home, ["rev-parse", "--verify", "--quiet", ref]).ok;
}

function isAncestor(home: string, ancestor: string, descendant: string): boolean {
	return gitStatus(home, ["merge-base", "--is-ancestor", "--", ancestor, descendant]).ok;
}

/**
 * refExists() and isAncestor() without blocking the event loop. Right after the asynchronous fetch at session start,
 * the usual "already up to date" answer took three more synchronous git calls (about 0.1 s each on Windows).
 */
async function revParseAsync(home: string, ref: string): Promise<string | undefined> {
	const args = ["rev-parse", "--verify", "--quiet", ref];
	const r = await gitStatusAsync(home, args, gitTimeoutForArgs(args));
	return r.ok ? r.stdout.trim() : undefined;
}

async function isAncestorAsync(home: string, ancestor: string, descendant: string): Promise<boolean> {
	const args = ["merge-base", "--is-ancestor", "--", ancestor, descendant];
	return (await gitStatusAsync(home, args, gitTimeoutForArgs(args))).ok;
}

/**
 * Nothing to pull (no origin/main, or HEAD already contains it), and then whether HEAD has commits the remote lacks:
 * the caller pushes those (PullResult.ahead).
 */
async function pullState(home: string): Promise<{ upToDate: boolean; ahead: boolean; hasHead: boolean }> {
	const remote = await revParseAsync(home, "refs/remotes/origin/main");
	const head = await revParseAsync(home, "HEAD");
	const hasHead = head !== undefined;
	if (remote === undefined) return { upToDate: true, ahead: hasHead, hasHead };
	if (!hasHead) return { upToDate: false, ahead: false, hasHead };
	if (head === remote) return { upToDate: true, ahead: false, hasHead };
	const contains = await isAncestorAsync(home, "refs/remotes/origin/main", "HEAD");
	return { upToDate: contains, ahead: contains, hasHead };
}

/** A ref lock older than this is a crashed git's leftover, not another fetch of this home in flight. */
const STALE_REF_LOCK_MS = 10 * 60_000;

/** True when the existing `file` lies in `dir`, by real path (macOS reports /private/var for /var). */
function isInside(dir: string, file: string): boolean {
	try {
		const rel = path.relative(fs.realpathSync(dir), fs.realpathSync(file));
		return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
	} catch {
		return false;
	}
}

/** The once-per-session notice naming a leftover ref lock that makes every fetch fail; undefined for a young lock. */
function staleRefLockNotice(home: string, stderr: string, sessionKey: string): string | undefined {
	const gitDir = resolveGitDir(home);
	const named = /Unable to create '([^'\r\n]+\.lock)'/.exec(stderr)?.[1];
	// The remote's own text lands in this stderr too: only a lock inside the git folder is ever named.
	const lockFile = named !== undefined && isInside(gitDir, path.resolve(home, named)) ? named : path.join(gitDir, "refs", "remotes", "origin", "main.lock");
	let mtimeMs: number;
	try {
		mtimeMs = fs.statSync(lockFile).mtimeMs;
	} catch {
		return undefined;
	}
	if (Date.now() - mtimeMs < STALE_REF_LOCK_MS || !noteOnce(sessionKey, "memory-stale-ref-lock")) return undefined;
	return `xiegent: memory pull skipped — a crashed git left ${sanitizeOneLine(lockFile, 400)}; remove that file to sync again`;
}

function resolveGitDir(home: string): string {
	const r = gitStatus(home, ["rev-parse", "--git-dir"]);
	if (r.ok && r.stdout.trim()) return path.resolve(home, r.stdout.trim());
	return path.join(home, ".git");
}

function hasMergeHead(home: string): boolean {
	return fs.existsSync(path.join(resolveGitDir(home), "MERGE_HEAD"));
}

function hasMergeInProgress(home: string): boolean {
	const gitDir = resolveGitDir(home);
	if (["MERGE_HEAD", "rebase-merge", "rebase-apply"].some((f) => fs.existsSync(path.join(gitDir, f)))) {
		return true;
	}
	const u = gitStatus(home, ["ls-files", "-u", "-z"]);
	return u.ok && u.stdout !== "";
}

function listUnmerged(home: string): string[] {
	const out = gitText(home, ["diff", "--name-only", "--diff-filter=U", "-z"]);
	return out.split("\0").filter(Boolean);
}

function readUnmergedStages(home: string): Map<string, Set<number>> {
	const stages = new Map<string, Set<number>>();
	const out = gitText(home, ["ls-files", "-u", "-z"]);
	for (const rec of out.split("\0")) {
		if (!rec) continue;
		const tab = rec.indexOf("\t");
		if (tab < 0) continue;
		const meta = rec.slice(0, tab).trim().split(/\s+/);
		const stage = Number(meta[2]);
		const rel = rec.slice(tab + 1);
		if (!rel || !Number.isInteger(stage)) continue;
		let set = stages.get(rel);
		if (!set) {
			set = new Set<number>();
			stages.set(rel, set);
		}
		set.add(stage);
	}
	return stages;
}

function readStageBytes(home: string, stage: number, rel: string): Buffer {
	return runGitSyncBuffer([...GIT_IDENTITY, "show", `:${stage}:${rel}`], {
		cwd: home,
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
		timeout: GIT_READ_TIMEOUT_MS,
		env: gitEnv(),
	});
}

function revisionHasPath(home: string, rev: string, rel: string): boolean {
	return gitStatus(home, ["cat-file", "-e", `${rev}:${rel}`]).ok;
}

function readRevisionBytes(home: string, rev: string, rel: string): Buffer {
	return runGitSyncBuffer([...GIT_IDENTITY, "show", `${rev}:${rel}`], {
		cwd: home,
		stdio: ["ignore", "pipe", "pipe"],
		maxBuffer: 64 * 1024 * 1024,
		timeout: GIT_READ_TIMEOUT_MS,
		env: gitEnv(),
	});
}

function sanitizeHost(raw: string): string {
	const cleaned = raw
		.replace(/[^A-Za-z0-9._-]+/g, "-")
		.replace(/-+/g, "-")
		.replace(/\.{2,}/g, ".")
		.replace(/^[._-]+|[._-]+$/g, "");
	const capped = cleaned.slice(0, 64).replace(/[._-]+$/g, "");
	return capped || "host";
}

function formatUtcTimestamp(date: Date): string {
	const d = Number.isNaN(date.getTime()) ? new Date() : date;
	const pad = (n: number) => String(n).padStart(2, "0");
	return (
		`${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
		`T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
	);
}

function pathExists(abs: string): boolean {
	try {
		fs.lstatSync(abs);
		return true;
	} catch {
		return false;
	}
}

function nextConflictCopyPath(
	home: string,
	rel: string,
	safeHost: string,
	ts: string,
	reservedLower: Set<string>,
): string {
	const dir = path.posix.dirname(rel);
	const base = path.posix.basename(rel);
	const ext = path.posix.extname(base);
	const stem = ext ? base.slice(0, -ext.length) : base;
	for (let n = 1; ; n++) {
		const suffix = n === 1 ? "" : `-${n}`;
		const name = `${stem}.conflict-${safeHost}-${ts}${suffix}${ext}`;
		const candidate = dir === "." ? name : `${dir}/${name}`;
		const lower = candidate.toLowerCase();
		if (!reservedLower.has(lower) && !pathExists(path.join(home, candidate))) {
			reservedLower.add(lower);
			return candidate;
		}
	}
}

function tryMergeLock(
	mergeLock: PullMemoryOptions["mergeLock"],
	baseText: string,
	oursText: string,
	theirsText: string,
): LockMergeResult {
	if (!mergeLock) return { ok: false };
	try {
		const res = mergeLock(baseText, oursText, theirsText);
		if (res && res.ok === true && typeof res.text === "string") return res;
		return { ok: false };
	} catch {
		return { ok: false };
	}
}

function joinNotices(lines: Array<string | undefined>): string | undefined {
	const present = lines.filter((l): l is string => l !== undefined && l !== "");
	return present.length > 0 ? present.join("\n") : undefined;
}

function conflictNotice(sessionKey: string, keptCopies: string[]): string | undefined {
	if (keptCopies.length === 0) return undefined;
	if (!noteOnce(sessionKey, "memory-conflict")) return undefined;
	const shown = keptCopies.slice(0, 3).join(", ");
	const extra = keptCopies.length > 3 ? ` 외 ${keptCopies.length - 3}개` : "";
	return `xiegent: memory sync conflict — kept ${keptCopies.length} local ${keptCopies.length === 1 ? "copy" : "copies"} (${shown}${extra})`;
}

function makeResult(status: PullStatus, keptCopies: string[], notice?: string, ahead = false): PullResult {
	const res: PullResult = notice !== undefined ? { status, notice, keptCopies } : { status, keptCopies };
	if (ahead) res.ahead = true;
	return res;
}

function dirtyNotice(sessionKey: string): string | undefined {
	return noteOnce(sessionKey, "memory-skipped-dirty")
		? "xiegent: memory pull skipped — uncommitted local changes prevent merge"
		: undefined;
}

function isRulesRelPath(rel: string): boolean {
	return rel === "global/rules.md" || /^projects\/[^/]+\/rules\.md$/.test(rel);
}

function listRulesRelPaths(home: string): string[] {
	const out: string[] = [];
	if (fs.existsSync(path.join(home, "global", "rules.md"))) out.push("global/rules.md");
	const projectsDir = path.join(home, "projects");
	try {
		for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
			if (!entry.isDirectory() || entry.name === "_merged") continue;
			const rel = `projects/${entry.name}/rules.md`;
			if (fs.existsSync(path.join(home, rel))) out.push(rel);
		}
	} catch {
		// no projects directory
	}
	return out;
}

function dirtyRulesPaths(home: string): Set<string> {
	const dirty = new Set<string>();
	const out = gitText(home, ["status", "--porcelain", "-z"]);
	const parts = out.split("\0");
	for (let i = 0; i < parts.length; i++) {
		const rec = parts[i];
		if (rec.length < 4) continue;
		const x = rec[0];
		const rel = rec.slice(3);
		if (x === "R" || x === "C") i++;
		if (isRulesRelPath(rel)) dirty.add(rel);
	}
	return dirty;
}

function isRulesParseable(raw: string): boolean {
	const normalized = raw.replace(/\r\n/g, "\n");
	if (/^(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/m.test(normalized)) return false;
	if (/^---(?:\n|$)/.test(normalized) && !/^---\n[\s\S]*?\n---(?:\n|$)/.test(normalized)) {
		return false;
	}
	return scanRules(normalized).headers.length > 0;
}

function dedupeRulesContent(raw: string): { text: string; changed: boolean } {
	const normalized = raw.replace(/\r\n/g, "\n");
	let frontmatter = "";
	let body = normalized;
	const fm = normalized.match(/^---\n[\s\S]*?\n---\n?/);
	if (fm) {
		frontmatter = fm[0];
		body = normalized.slice(fm[0].length);
	}
	const bodyLines = body.split("\n");
	const outLines: string[] = [];
	const seenBySection = new Map<string, Set<string>>();
	let currentSection: string | null = null;
	let dropped = false;
	for (const line of bodyLines) {
		const secMatch = line.match(/^##\s+(.+?)\s*$/);
		if (secMatch) {
			currentSection = secMatch[1].trim();
			if (!seenBySection.has(currentSection)) seenBySection.set(currentSection, new Set<string>());
			outLines.push(line);
			continue;
		}
		if (currentSection !== null && line.startsWith("- ")) {
			const seen = seenBySection.get(currentSection)!;
			if (seen.has(line)) {
				dropped = true;
				continue;
			}
			seen.add(line);
		}
		outLines.push(line);
	}
	if (!dropped) return { text: raw, changed: false };
	return { text: frontmatter + outLines.join("\n"), changed: true };
}

function gitAddPaths(home: string, rels: string[]): void {
	const CHUNK = 50;
	for (let i = 0; i < rels.length; i += CHUNK) {
		gitText(home, ["add", "--", ...rels.slice(i, i + CHUNK)]);
	}
}

function rulesOverCapNotice(home: string, sessionKey: string): string | undefined {
	const overScopes: string[] = [];
	for (const rel of listRulesRelPaths(home)) {
		const text = fs.readFileSync(path.join(home, rel), "utf8");
		if (rulesTextBytes(text) > SCOPE_CAP) {
			overScopes.push(rel === "global/rules.md" ? "global" : rel.split("/")[1]);
		}
	}
	if (overScopes.length === 0) return undefined;
	if (!noteOnce(sessionKey, "memory-rules-over-cap")) return undefined;
	// A rules write over the cap tidies the scope once and retries (index.ts writeAfterCapTidy), so the user has nothing to clean up.
	return `xiegent: 기억 규칙이 ${SCOPE_CAP}바이트를 넘었습니다(${overScopes.join(", ")}) — 줄은 모두 남았고, 다음 규칙 저장 때 자동 정리가 먼저 돕니다`;
}

export async function pullMemory(home: string, opts: PullMemoryOptions): Promise<PullResult> {
	let remote: RemoteCheckResult;
	try {
		remote = await opts.checkRemote(home, "pull");
	} catch {
		remote = { ok: false, reason: "remote guard check failed" };
	}
	if (!remote.ok) {
		if (remote.localOnly) {
			return makeResult("local-only", []);
		}
		const notice = noteOnce(opts.sessionKey, "memory-remote-blocked")
			? `xiegent: memory pull blocked (${sanitizeOneLine(remote.reason || "unsafe remote")})`
			: undefined;
		return makeResult("blocked", [], notice);
	}

	const fetchTimeout = opts.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;
	const fetched = await gitStatusAsync(home, ["fetch", "--prune", "--", "origin"], fetchTimeout);
	if (!fetched.ok) {
		// Another fetch of this home (a second session, or a push updating origin/main) holds a ref lock: that
		// process pulls, so this one skips silently as it does on a held store lock. Messages are in the C locale.
		if (/cannot lock ref|unable to update local ref/i.test(fetched.stderr)) {
			return makeResult("skipped-locked", [], staleRefLockNotice(home, fetched.stderr, opts.sessionKey));
		}
		const notice = noteOnce(opts.sessionKey, "memory-offline")
			? "xiegent: memory remote offline — continuing with local memory"
			: undefined;
		return makeResult("offline", [], notice);
	}
	// The same answer is checked again under the lock: a commit or another pull may land in between.
	const before = await pullState(home);
	if (before.upToDate) return makeResult("up-to-date", [], rulesOverCapNotice(home, opts.sessionKey), before.ahead);

	let lockToken: string | undefined;
	// Marked before the lock is taken: acquireLock yields after creating the lock file, and a write of this
	// process starting in that gap must already see the pull (store.ts markPullHoldingLock).
	let endPull: () => void = () => {};
	markPullHoldingLock(home, new Promise<void>((resolve) => (endPull = resolve)));
	try {
		const lock = await acquireLock(home, 0);
		lockToken = lock.token;
	} catch (err) {
		endPull();
		if (isLockHeldError(home, err)) {
			return makeResult("skipped-locked", []);
		}
		throw err;
	}

	try {
		const { upToDate, ahead, hasHead } = await pullState(home);
		if (upToDate) return makeResult("up-to-date", [], rulesOverCapNotice(home, opts.sessionKey), ahead);

		if (hasMergeInProgress(home)) {
			return makeResult("skipped-dirty", [], dirtyNotice(opts.sessionKey));
		}

		const canFastForward = !hasHead || isAncestor(home, "HEAD", "refs/remotes/origin/main");
		if (canFastForward) {
			const hadMergeBefore = hasMergeHead(home);
			const ff = gitStatus(home, ["merge", "--ff-only", "--", "origin/main"]);
			if (ff.ok) {
				return makeResult("fast-forward", [], rulesOverCapNotice(home, opts.sessionKey));
			}
			if (!hadMergeBefore && hasMergeHead(home)) {
				gitStatus(home, ["merge", "--abort"]);
			}
			return makeResult("skipped-dirty", [], dirtyNotice(opts.sessionKey));
		}

		const hadMergeBefore = hasMergeHead(home);
		const createdCopies: string[] = [];
		try {
			const dirtyRulesBefore = dirtyRulesPaths(home);
			const m = gitStatus(home, ["merge", "--no-edit", "--no-commit", "--", "origin/main"]);
			const unmerged = m.ok ? [] : listUnmerged(home);
			if (!m.ok && unmerged.length === 0) {
				if (!hadMergeBefore && hasMergeHead(home)) {
					gitStatus(home, ["merge", "--abort"]);
				}
				return makeResult("skipped-dirty", [], dirtyNotice(opts.sessionKey));
			}

			const safeHost = sanitizeHost(opts.hostname ? opts.hostname() : os.hostname());
			const ts = formatUtcTimestamp(opts.now ? opts.now() : new Date());
			const reservedLower = new Set<string>();
			const keptCopies: string[] = [];
			const pathsToStage: string[] = [];
			const unmergedSet = new Set(unmerged);
			let mergedEnvLock = false;

			if (unmerged.length > 0) {
				const stagesByPath = readUnmergedStages(home);
				for (const rel of unmerged) {
					if (!validateSafeText(rel)) {
						throw new PullBlockedError("memory-pull-blocked", formatBlockReason(rel, "unsafe-path"));
					}
					const stages = stagesByPath.get(rel);
					if (!stages || (!stages.has(2) && !stages.has(3))) {
						throw new Error(`xiegent-memory: missing unmerged stages for ${rel}`);
					}

					if (rel.toLowerCase() === "overlay/env-lock.json" && opts.mergeLock && stages.has(2) && stages.has(3)) {
						const baseText = stages.has(1) ? readStageBytes(home, 1, rel).toString("utf8") : "";
						const oursText = readStageBytes(home, 2, rel).toString("utf8");
						const theirsText = readStageBytes(home, 3, rel).toString("utf8");
						const mergedLock = tryMergeLock(opts.mergeLock, baseText, oursText, theirsText);
						if (mergedLock.ok) {
							const scan = scanSecrets(mergedLock.text);
							if (scan.found) {
								throw new PullBlockedError("memory-secret-blocked", formatBlockReason(rel, scan.rules.join(",")));
							}
							if (checkSymlinkEscape(home, [rel]).length > 0) {
								throw new PullBlockedError("memory-pull-blocked", formatBlockReason(rel, "symlink-escape"));
							}
							const absLock = path.join(home, rel);
							fs.mkdirSync(path.dirname(absLock), { recursive: true });
							fs.writeFileSync(absLock, mergedLock.text);
							pathsToStage.push(rel);
							mergedEnvLock = true;
							continue;
						}
					}

					if (stages.has(2)) {
						const oursBytes = readStageBytes(home, 2, rel);
						const copyRel = nextConflictCopyPath(home, rel, safeHost, ts, reservedLower);
						if (checkSymlinkEscape(home, [copyRel]).length > 0) {
							throw new PullBlockedError("memory-pull-blocked", formatBlockReason(copyRel, "symlink-escape"));
						}
						const absCopy = path.join(home, copyRel);
						fs.mkdirSync(path.dirname(absCopy), { recursive: true });
						createdCopies.push(absCopy);
						fs.writeFileSync(absCopy, oursBytes);
						keptCopies.push(copyRel);
						pathsToStage.push(copyRel);
					}

					if (stages.has(3)) {
						gitText(home, ["checkout", "--theirs", "--", rel]);
						pathsToStage.push(rel);
					} else {
						gitText(home, ["rm", "-f", "--", rel]);
					}
				}
			}

			// Validate, deduplicate, and secret-scan all union-merged rules.md files before committing.
			const cachedOut = gitText(home, ["diff", "--cached", "--name-only", "-z", "HEAD", "--"]);
			const rulesInIndex = [
				...new Set(
					cachedOut
						.split("\0")
						.filter((r) => r && isRulesRelPath(r) && !unmergedSet.has(r) && !dirtyRulesBefore.has(r) && fs.existsSync(path.join(home, r))),
				),
			];
			for (const rel of rulesInIndex) {
				if (checkSymlinkEscape(home, [rel]).length > 0) {
					throw new PullBlockedError("memory-pull-blocked", formatBlockReason(rel, "symlink-escape"));
				}
				const raw = fs.readFileSync(path.join(home, rel), "utf8");
				if (!isRulesParseable(raw)) {
					if (revisionHasPath(home, "HEAD", rel)) {
						const oursBytes = readRevisionBytes(home, "HEAD", rel);
						const copyRel = nextConflictCopyPath(home, rel, safeHost, ts, reservedLower);
						if (checkSymlinkEscape(home, [copyRel]).length > 0) {
							throw new PullBlockedError("memory-pull-blocked", formatBlockReason(copyRel, "symlink-escape"));
						}
						const absCopy = path.join(home, copyRel);
						fs.mkdirSync(path.dirname(absCopy), { recursive: true });
						createdCopies.push(absCopy);
						fs.writeFileSync(absCopy, oursBytes);
						keptCopies.push(copyRel);
						pathsToStage.push(copyRel);
					}
					if (revisionHasPath(home, "refs/remotes/origin/main", rel)) {
						gitText(home, ["checkout", "refs/remotes/origin/main", "--", rel]);
						pathsToStage.push(rel);
					} else {
						gitText(home, ["rm", "-f", "--", rel]);
					}
					continue;
				}
				const deduped = dedupeRulesContent(raw);
				const finalText = deduped.changed ? deduped.text : raw;
				const scan = scanSecrets(finalText);
				if (scan.found) {
					throw new PullBlockedError("memory-secret-blocked", formatBlockReason(rel, scan.rules.join(",")));
				}
				if (deduped.changed) {
					fs.writeFileSync(path.join(home, rel), deduped.text);
					pathsToStage.push(rel);
				}
			}

			if (pathsToStage.length > 0) {
				gitAddPaths(home, [...new Set(pathsToStage)]);
			}

			if (unmerged.length > 0 || keptCopies.length > 0) {
				const commitMsg =
					keptCopies.length > 0
						? "xiegent-memory: resolve sync conflict (kept local copies)"
						: mergedEnvLock
							? "xiegent-memory: resolve sync conflict (merged env-lock)"
							: "xiegent-memory: resolve sync conflict";
				gitText(home, ["commit", "-qm", commitMsg]);
			} else {
				gitText(home, ["commit", "--no-edit", "-q"]);
			}

			const notice = joinNotices([
				conflictNotice(opts.sessionKey, keptCopies),
				rulesOverCapNotice(home, opts.sessionKey),
			]);
			return makeResult("merged", keptCopies, notice, true);
		} catch (err) {
			if (!hadMergeBefore && hasMergeHead(home)) {
				gitStatus(home, ["merge", "--abort"]);
			}
			for (const absCopy of createdCopies) {
				try {
					fs.unlinkSync(absCopy);
				} catch {
					// already removed
				}
			}
			if (err instanceof PullBlockedError) {
				const notice = noteOnce(opts.sessionKey, err.kind)
					? `xiegent: memory pull ${err.noticeLine}`
					: undefined;
				return makeResult("blocked", [], notice);
			}
			const notice = noteOnce(opts.sessionKey, "memory-merge-failed")
				? "xiegent: memory pull aborted — merge failed or output exceeded limit"
				: undefined;
			return makeResult("blocked", [], notice);
		}
	} finally {
		if (lockToken !== undefined) releaseLock(home, lockToken);
		endPull();
	}
}

export async function pullAndMerge(home: string, opts: PullMemoryOptions): Promise<boolean> {
	const res = await pullMemory(home, opts);
	if (res.status !== "up-to-date" && res.status !== "fast-forward" && res.status !== "merged") {
		return false;
	}
	if (refExists(home, "refs/remotes/origin/main")) {
		return isAncestor(home, "refs/remotes/origin/main", "HEAD");
	}
	return true;
}
