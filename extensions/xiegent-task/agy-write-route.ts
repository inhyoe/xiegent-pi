/**
 * Which agy attempts run as write children, and on what clone target (balanced spec 2026-12-06, Requirement 2, W5b-2).
 *
 * An agy attempt is a write attempt when its child is a mode A role child that may edit: a role-table route
 * (`limitRoute`), not a reviewer, an edit or write tool, and a non-empty file scope. Before every such spawn the host
 * pass-list is read again ("쓰기 후보를 띄울 때마다 0단계 통과 목록을 검사"): the attempt's model must be one of the
 * table's agy models the list admits now, else nothing spawns. The scope becomes repository-relative paths of the
 * source's top folder; an entry outside it refuses the attempt. Each attempt gets a fresh task id (a clone is never
 * reused), so a retained clone of an earlier attempt or session never blocks a new one.
 */
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { type RunGit, runControlledGit, validAgyTaskId } from "./agy-acceptance.ts";
import type { AgyWriteTarget } from "./agy-write-task.ts";
import type { ChildSpec } from "./child-run.ts";

const EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

/** A role child that may edit inside a file scope (the caller has checked that the attempt's model is agy). */
export function isAgyWriteAttempt(spec: ChildSpec): boolean {
	return (
		spec.limitRoute !== undefined &&
		spec.target !== "agent:reviewer" &&
		(spec.tools.includes("edit") || spec.tools.includes("write")) &&
		Array.isArray(spec.files) &&
		spec.files.length > 0
	);
}

/** The table id among `ids` whose agy ref is `ref`, bare or with an effort suffix (`agy/gemini-4-neon-medium`). */
export function agyTableIdOf(models: unknown, ids: readonly string[], ref: string): string | undefined {
	if (typeof models !== "object" || models === null) return undefined;
	for (const id of ids) {
		if (!Object.hasOwn(models, id)) continue;
		const base = (models as Record<string, { pi?: { ref?: unknown } } | undefined>)[id]?.pi?.ref;
		if (typeof base !== "string" || !base.startsWith("agy/")) continue;
		if (ref === base || (ref.startsWith(`${base}-`) && EFFORTS.has(ref.slice(base.length + 1)))) return id;
	}
	return undefined;
}

/** Native realpath of the nearest existing ancestor with the rest appended: a new file's folder decides where it is. */
function realish(p: string): string | undefined {
	const rest: string[] = [];
	for (let cur = p; ; ) {
		try {
			if (fs.lstatSync(cur, { throwIfNoEntry: false })) {
				const real = fs.realpathSync.native(cur);
				if (rest.length && !fs.statSync(real).isDirectory()) return undefined;
				return path.join(real, ...rest);
			}
		} catch {
			// A dangling link, a non-directory or an unreadable ancestor is not a new file.
			return undefined;
		}
		const parent = path.dirname(cur);
		if (parent === cur) return undefined;
		rest.unshift(path.basename(cur));
		cur = parent;
	}
}

/**
 * Absolute scope entries (a trailing "/" for a folder) as repository-relative "/" paths under `top`, or undefined when an
 * entry is empty, has NUL, is the top itself, or lies outside it.
 */
export function repoRelativeFiles(files: readonly string[], top: string, platform: string = process.platform): string[] | undefined {
	const out: string[] = [];
	// `top` and each existing ancestor have native realpath spelling. win32.relative would also
	// fold two distinct sibling directories on a case-sensitive Windows filesystem.
	const prefix = top.endsWith(path.sep) ? top : top + path.sep;
	for (const f of files) {
		if (typeof f !== "string" || !path.isAbsolute(f) || f.includes("\0") || f.split(platform === "win32" ? /[\\/]/ : "/").includes("..")) return undefined;
		const dir = f.endsWith("/") || (platform === "win32" && f.endsWith("\\"));
		const real = realish(path.resolve(f));
		if (!real || real === top || !real.startsWith(prefix)) return undefined;
		const rel = real.slice(prefix.length);
		out.push(rel.split(path.sep).join("/") + (dir ? "/" : ""));
	}
	return out;
}

export type AgyWritePlan = { ok: true; target: AgyWriteTarget } | { ok: false; reason: string };

/** Decides one agy write attempt from the pass-list's current `allow`, the source's top folder and the child's scope. */
export async function planAgyWrite(opts: {
	spec: ChildSpec;
	taskId: string | undefined;
	models: unknown;
	allow: readonly string[];
	root?: string;
	runGit?: RunGit;
}): Promise<AgyWritePlan> {
	if (!opts.spec.files?.length) return { ok: false, reason: "agy-no-write-scope" };
	if (!agyTableIdOf(opts.models, opts.allow, opts.spec.model ?? "")) return { ok: false, reason: "agy-write-not-enabled" };
	let top: string;
	try {
		const out = await (opts.runGit ?? runControlledGit)(opts.spec.cwd, ["rev-parse", "--show-toplevel"]);
		top = fs.realpathSync.native(out.replace(/\r?\n$/, ""));
	} catch {
		return { ok: false, reason: "cannot read repository root folder" };
	}
	const files = repoRelativeFiles(opts.spec.files, top);
	if (!files?.length) return { ok: false, reason: "files is empty or outside repository" };
	const taskId = `${validAgyTaskId(opts.taskId) && opts.taskId.length <= 100 ? opts.taskId : "task"}-${randomBytes(4).toString("hex")}`;
	return { ok: true, target: { source: top, files, taskId, ...(opts.root ? { root: opts.root } : {}), ...(opts.runGit ? { runGit: opts.runGit } : {}) } };
}
