/**
 * 자식 환경 (task env): the PI_TASK_* environment contract between a parent and its child task
 * processes (see GLOSSARY.md). One module owns the variable names, the write side
 * (serialization in extensions/xiegent-task/retry.ts: childEnv) and the read side
 * (interpretation in extensions/xiegent-task/child-guards.ts and
 * extensions/xiegent-guard/reads/index.ts), plus the "is this a child?" check.
 *
 * No pi imports: tests import this module directly.
 */

/** Environment variable names the parent sets for each child process. */
export const TASK_DEPTH_ENV = "PI_TASK_DEPTH";
export const TASK_BASH_ALLOW_ENV = "PI_TASK_BASH_ALLOW";
export const TASK_GIT_WRITE_ENV = "PI_TASK_GIT_WRITE";
export const TASK_FINAL_FORMAT_ENV = "PI_TASK_FINAL_FORMAT";
export const TASK_FINAL_HINT_ENV = "PI_TASK_FINAL_HINT";
export const TASK_FILES_ENV = "PI_TASK_FILES";
export const TASK_MUST_READ_ENV = "PI_TASK_MUST_READ";
export const TASK_MUST_REPORT_ENV = "PI_TASK_MUST_REPORT";
export const TASK_MAILBOX_ENV = "PI_TASK_MAILBOX";
export const TASK_EDIT_LIMIT_ENV = "PI_TASK_EDIT_LIMIT";
export const TASK_TEMP_FILES_ENV = "PI_TASK_TEMP_FILES";
export const TASK_CODEGRAPH_ENV = "XIEGENT_TASK_CODEGRAPH";

/** The decoded child environment: depth, the role's bash allowlist (command prefixes), git-write exemption, final-format regex and hint, assigned files, required reads, required report names, the optional mailbox dir, and whether temporary files are free. */
export interface TaskEnv {
	depth: number;
	bashAllow: string[];
	gitWrite: boolean;
	finalFormat?: string;
	finalHint?: string;
	files: string[];
	mustRead: string[];
	mustReport: string[];
	mailbox?: string;
	editLimit?: "small";
	/** The child's bash writes temporary files anyway, so edit and write may too, also when it has assigned files. */
	tempFiles?: boolean;
}

/**
 * Serializes a TaskEnv to the PI_TASK_* strings the child process reads. Produces byte-identical
 * output to the previous hand-encoded childEnv: depth as a plain number string, the allowlist
 * comma-joined, git-write as "1" or "", format/hint defaulting to "", files as JSON or "" when
 * empty, must-read/must-report always as JSON, the mailbox dir defaulting to "", and temp-files as "1" or "".
 */
export function encodeTaskEnv(v: TaskEnv): Record<string, string> {
	return {
		[TASK_DEPTH_ENV]: String(v.depth),
		[TASK_BASH_ALLOW_ENV]: v.bashAllow.join(","),
		[TASK_GIT_WRITE_ENV]: v.gitWrite ? "1" : "",
		[TASK_FINAL_FORMAT_ENV]: v.finalFormat ?? "",
		[TASK_FINAL_HINT_ENV]: v.finalHint ?? "",
		[TASK_FILES_ENV]: v.files.length ? JSON.stringify(v.files) : "",
		[TASK_MUST_READ_ENV]: JSON.stringify(v.mustRead),
		[TASK_MUST_REPORT_ENV]: JSON.stringify(v.mustReport),
		[TASK_MAILBOX_ENV]: v.mailbox ?? "",
		[TASK_EDIT_LIMIT_ENV]: v.editLimit ?? "",
		[TASK_TEMP_FILES_ENV]: v.tempFiles ? "1" : "",
	};
}

/** Parses one JSON list variable the way the readers always did: bad JSON or a non-array means []. */
function jsonStrings(raw: string | undefined, dropEmpty: boolean): string[] {
	if (!raw) return [];
	try {
		const v: unknown = JSON.parse(raw);
		if (!Array.isArray(v)) return [];
		return v.filter((x): x is string => typeof x === "string" && (!dropEmpty || x.length > 0));
	} catch {
		return [];
	}
}

/**
 * Reads a TaskEnv from the given environment (process.env by default), tolerating what the readers
 * always tolerated: missing variables become defaults, bad JSON becomes [], and the allowlist CSV
 * is trimmed and filtered. Empty format/hint strings read back as undefined.
 */
export function readTaskEnv(env: Record<string, string | undefined> = process.env): TaskEnv {
	const mailbox = env[TASK_MAILBOX_ENV];
	return {
		depth: taskDepth(env),
		bashAllow: (env[TASK_BASH_ALLOW_ENV] ?? "").split(",").map((s) => s.trim()).filter(Boolean),
		gitWrite: env[TASK_GIT_WRITE_ENV] === "1",
		finalFormat: env[TASK_FINAL_FORMAT_ENV] || undefined,
		finalHint: env[TASK_FINAL_HINT_ENV] || undefined,
		files: jsonStrings(env[TASK_FILES_ENV], false),
		mustRead: jsonStrings(env[TASK_MUST_READ_ENV], true),
		mustReport: jsonStrings(env[TASK_MUST_REPORT_ENV], true),
		...(mailbox ? { mailbox } : {}),
		...(env[TASK_EDIT_LIMIT_ENV] === "small" ? { editLimit: "small" as const } : {}),
		...(env[TASK_TEMP_FILES_ENV] === "1" ? { tempFiles: true } : {}),
	};
}

/** The child depth from the environment: 0 when missing or unparsable (same expression the lead used). */
export function taskDepth(env: Record<string, string | undefined> = process.env): number {
	return Number(env[TASK_DEPTH_ENV] ?? "0") || 0;
}

/** Whether this process is a child task worker (depth > 0). */
export function isChild(env: Record<string, string | undefined> = process.env): boolean {
	return taskDepth(env) > 0;
}
