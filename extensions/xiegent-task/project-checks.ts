import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import * as pi from "@earendil-works/pi-coding-agent";
import { findRepoRoot, validateCheck } from "./checks.ts";

type Profile = string[] | "invalid" | "unapproved" | undefined;

// Pi can report effective trust without a prompt in a checkout with no .pi resources.
// Running inferred commands needs saved trust as well, except in the package Pi already loaded.
function approved(cwd: string): boolean {
	try {
		const saved = new pi.ProjectTrustStore(pi.getAgentDir()).get(cwd);
		if (saved !== null) return saved;
		const loaded = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
		return fs.realpathSync.native(cwd) === fs.realpathSync.native(loaded);
	} catch {
		return false;
	}
}

/** Re-read both trust decisions for each process, not the child-editable command list. */
export function stillTrusted(ctx: Parameters<typeof projectChecks>[0] | undefined, project: string): boolean {
	try {
		return ctx?.isProjectTrusted?.() === true && path.resolve(ctx.cwd) === project && approved(project);
	} catch {
		return false;
	}
}

// Paths in .xiegent/verify.json are repository-relative filenames or directory prefixes ending in /.
// Never inherit trust from a sibling checkout, or follow links to another project's config.
export function projectChecks(ctx: { cwd: string; isProjectTrusted?(): boolean }, cwd: string, files: string[]): Profile {
	if (!files.length || !ctx.isProjectTrusted?.() || path.resolve(ctx.cwd) !== cwd || findRepoRoot(cwd) !== cwd) return;
	const config = path.join(cwd, ".xiegent", "verify.json");
	let raw: unknown;
	try {
		const dir = fs.lstatSync(path.dirname(config));
		if (!dir.isDirectory()) return "invalid";
		const stat = fs.lstatSync(config);
		if (!stat.isFile() || stat.size > 64 * 1024) return "invalid";
		raw = JSON.parse(fs.readFileSync(config, "utf8"))?.taskChecks;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : "invalid";
	}
	if (raw === undefined) return;
	if (!Array.isArray(raw) || raw.length > 64) return "invalid";
	const targets = files.map((file) => ({
		relative: path.relative(cwd, path.resolve(cwd, file)).split(path.sep).join("/"),
		directory: file.endsWith("/") || file.endsWith(path.sep),
	}));
	const selected = new Set<string>();
	for (const rule of raw) {
		if (!Array.isArray(rule?.paths) || !rule.paths.length || !Array.isArray(rule.checks) || !rule.checks.length) return "invalid";
		let matched = false;
		for (const name of rule.paths) {
			if (typeof name !== "string" || !name || name.includes("\\") || name.startsWith("/") || name.split("/").includes("..")) return "invalid";
			const dir = name.endsWith("/");
			if (targets.some(({ relative, directory }) =>
				(directory && (relative === "" || name.startsWith(relative + "/"))) ||
				(dir ? relative === name.slice(0, -1) || relative.startsWith(name) : relative === name)
			)) matched = true;
		}
		if (!matched) continue;
		for (const check of rule.checks) {
			if (!validateCheck(check).ok) return "invalid";
			selected.add(check);
			if (selected.size > 5) return "invalid";
		}
	}
	if (!selected.size) return;
	return approved(cwd) ? [...selected] : "unapproved";
}
