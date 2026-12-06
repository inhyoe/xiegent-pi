/**
 * Pre-push verification storage: required commands for a repo and the
 * record of successful runs kept in <git-dir>/xiegent-verify.json. The
 * record lives in the (per-worktree) git dir so another process - the
 * devops child that ran the checks, say - and the process judging the
 * push share it without any in-memory state. No pi imports.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { detectRequiredCommands, normalizeCommandText } from "./gate.ts";
import { canonicalPathForCompare } from "./repo.ts";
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
