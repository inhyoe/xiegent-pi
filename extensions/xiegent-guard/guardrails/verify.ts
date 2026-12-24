/**
 * Pre-push verification storage: required commands for a repo and the
 * record of successful runs kept in <git-dir>/xiegent-verify.json. The
 * record lives in the (per-worktree) git dir so another process - the
 * devops child that ran the checks, say - and the process judging the
 * push share it without any in-memory state. No pi imports.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { detectRequiredCommands, matchVerifyExecution, normalizeCommandText, parseVerifyExecution } from "./gate.ts";
import { canonicalPathForCompare, normalizeRealPath } from "./repo.ts";
import type { RepoInfo } from "./repo.ts";

/**
 * One successful verify run: the HEAD it ran on, the required command it
 * satisfies, and the directory it ran in. The directory is what stops a
 * subpackage's own `npm run typecheck` (a monorepo's x/) from satisfying
 * the root requirement: a record only counts for the repo root.
 */
export interface VerifyRecord {
	head: string;
	command: string;
	dir?: string;
	at?: string;
}

function readTextIfPresent(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
}

/**
 * Required pre-push commands for a repo root: `<root>/.xiegent/verify.json`
 * when it parses, otherwise auto-detected from pubspec.yaml / package.json.
 */
export function loadRequiredCommands(root: string): string[] {
	const verifyConfigText = readTextIfPresent(path.join(root, ".xiegent", "verify.json"));
	const packageJsonText = readTextIfPresent(path.join(root, "package.json"));
	let hasPubspec = false;
	try {
		hasPubspec = fs.existsSync(path.join(root, "pubspec.yaml"));
	} catch {
		hasPubspec = false;
	}
	return detectRequiredCommands({ verifyConfigText, hasPubspec, packageJsonText });
}

/**
 * Required commands of every folder at or above `dir`, spelled as given and as its real path: the repository root is one of them
 * unless GIT_DIR or GIT_WORK_TREE move it. A run that matches none of them cannot be a verify run of its repository.
 */
export function requiredCommandsAbove(dir: string): string[] {
	const all = new Set<string>();
	for (const start of new Set([path.resolve(dir), normalizeRealPath(dir)])) {
		for (let d = start; ; d = path.dirname(d)) {
			for (const c of loadRequiredCommands(d)) all.add(c);
			if (path.dirname(d) === d) break;
		}
	}
	return [...all];
}

/**
 * True when the push is the last step of a verify run: `[cd <root> &&] <required> && ... && git push ...`, in the repository root,
 * joined by `&&` alone (parseVerifyExecution's shape: no `;`, `|`, `||`, `&`, subshell or later `cd`), with every missing command
 * in it. Then the push runs only after each of them exited 0 at this HEAD.
 */
export function pushEndsVerifyRun(command: string, cwd: string, repo: RepoInfo, required: string[], missing: string[]): boolean {
	// No redirection, group, substitution or separator other than `&&` anywhere, quoted or not (parseVerifyExecution reads past some).
	if (/[()<>{}`$|;&\n]/.test(command.replace(/&&/g, ""))) return false;
	const run = parseVerifyExecution(command, cwd);
	if (run === undefined || canonicalPathForCompare(run.dir) !== canonicalPathForCompare(repo.root)) return false;
	const push = run.commandWords[run.commandWords.length - 1];
	const checks = run.commandWords.slice(0, -1);
	if (push[0] !== "git" || push[1] !== "push" || checks.length === 0) return false;
	const ran = matchVerifyExecution({ dir: run.dir, commandWords: checks }, required);
	return ran !== undefined && missing.every((c) => ran.includes(c));
}

/** Where the verify records for a repo's worktree live. */
export function verifyRecordsPath(repo: RepoInfo): string {
	return path.join(repo.gitDir, "xiegent-verify.json");
}

/** All records stored for this worktree ({records:[...]} or a bare array). */
export function loadVerifyRecords(repo: RepoInfo): VerifyRecord[] {
	try {
		const parsed: unknown = JSON.parse(fs.readFileSync(verifyRecordsPath(repo), "utf8"));
		const list: unknown = Array.isArray(parsed)
			? parsed
			: parsed != null && typeof parsed === "object"
				? (parsed as Record<string, unknown>).records
				: undefined;
		if (!Array.isArray(list)) return [];
		return list.filter(
			(r): r is VerifyRecord =>
				!!r &&
				typeof r === "object" &&
				!Array.isArray(r) &&
				typeof (r as Record<string, unknown>).head === "string" &&
				typeof (r as Record<string, unknown>).command === "string",
		);
	} catch {
		return [];
	}
}

/** Records one successful required command for the repo's current HEAD, run in dir. */
export function recordVerify(repo: RepoInfo, command: string, dir: string): void {
	try {
		const records = loadVerifyRecords(repo).filter(
			(r) =>
				!(
					r.head.toLowerCase() === repo.head &&
					normalizeCommandText(r.command) === normalizeCommandText(command) &&
					(r.dir === undefined || canonicalPathForCompare(r.dir) === canonicalPathForCompare(dir))
				),
		);
		records.push({ head: repo.head, command, dir, at: new Date().toISOString() });
		fs.writeFileSync(verifyRecordsPath(repo), `${JSON.stringify({ records }, null, 2)}\n`, "utf8");
	} catch {
		// A record that cannot be written only means the push guard will
		// ask again; never throw into a tool_result handler.
	}
}

/**
 * Required commands with no successful record for the repo's current HEAD.
 * Requirements are read from the repo root, so only a run in that root
 * counts: a verify run inside a subpackage (monorepo x/) ran that package's
 * script, not the one the push has to prove.
 */
export function missingVerifyCommands(repo: RepoInfo, required: string[]): string[] {
	const root = canonicalPathForCompare(repo.root);
	const done = new Set(
		loadVerifyRecords(repo)
			.filter(
				(r) =>
					r.head.toLowerCase() === repo.head &&
					typeof r.dir === "string" &&
					canonicalPathForCompare(r.dir) === root,
			)
			.map((r) => normalizeCommandText(r.command)),
	);
	return required.filter((c) => !done.has(normalizeCommandText(c)));
}
