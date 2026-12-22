/**
 * Orca CLI binary discovery and session availability (no child-process spawns: sync fs only).
 *
 * Orca-only features stay off unless BOTH are true:
 * 1. An `orca` executable is installed (via explicit `XIEGENT_ORCA_BIN` or on `PATH`).
 * 2. This process is running inside an Orca session (non-blank Orca session env vars).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_WIN_PATHEXT = ".COM;.EXE;.BAT;.CMD";

const ORCA_SESSION_ENV_VARS = [
	"ORCA_PANE_KEY",
	"ORCA_TAB_ID",
	"ORCA_WORKTREE_ID",
	"ORCA_TERMINAL_HANDLE",
	"ORCA_STRUCTURED_SESSION",
] as const;

export interface OrcaAvailableOptions {
	platform?: string;
	orcaInstalled?: () => boolean;
}

function readEnv(env: NodeJS.ProcessEnv | null | undefined, name: string, caseInsensitive: boolean): { present: boolean; value: string | undefined } {
	if (!env || typeof env !== "object") return { present: false, value: undefined };
	if (Object.prototype.hasOwnProperty.call(env, name)) {
		const value = env[name];
		return { present: value !== undefined, value };
	}
	if (!caseInsensitive) return { present: false, value: undefined };
	const target = name.toLowerCase();
	for (const key of Object.keys(env)) {
		if (key.toLowerCase() === target) {
			const value = env[key];
			return { present: value !== undefined, value };
		}
	}
	return { present: false, value: undefined };
}

function isExecutableFile(filePath: string, platform: string): boolean {
	try {
		const st = fs.statSync(filePath);
		if (!st.isFile()) return false;
		if (platform !== "win32") fs.accessSync(filePath, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

function windowsExtensions(env: NodeJS.ProcessEnv | null | undefined): string[] {
	const raw = readEnv(env, "PATHEXT", true).value;
	const source = typeof raw === "string" && raw.trim() !== "" ? raw : DEFAULT_WIN_PATHEXT;
	const exts: string[] = [];
	const seen = new Set<string>();
	for (const part of source.split(";")) {
		const trimmed = part.trim();
		if (!trimmed) continue;
		const ext = trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
		for (const candidate of [ext.toLowerCase(), ext]) {
			if (!seen.has(candidate)) {
				seen.add(candidate);
				exts.push(candidate);
			}
		}
	}
	return exts;
}

/**
 * Locates the `orca` executable via `XIEGENT_ORCA_BIN` (explicit override; empty/blank means not installed)
 * or `PATH` (Windows PATHEXT + lowercase extensions; POSIX `X_OK` + regular file). Never spawns or throws.
 */
export function findOrcaBin(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): string | undefined {
	try {
		const isWin = platform === "win32";
		const override = readEnv(env, "XIEGENT_ORCA_BIN", isWin);
		if (override.present) {
			const candidate = typeof override.value === "string" ? override.value.trim() : "";
			if (!candidate) return undefined;
			return isExecutableFile(candidate, platform) ? candidate : undefined;
		}
		const pathVar = readEnv(env, "PATH", isWin).value;
		if (typeof pathVar !== "string" || (isWin ? pathVar.trim() === "" : pathVar === "")) return undefined;
		const sep = isWin ? ";" : ":";
		const names = isWin ? windowsExtensions(env).map((ext) => `orca${ext}`) : ["orca"];
		for (const entry of pathVar.split(sep)) {
			let dir = isWin ? entry.trim() : entry;
			if (isWin && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
				dir = dir.slice(1, -1).trim();
			}
			if (dir === "") continue;
			for (const name of names) {
				const full = path.join(dir, name);
				if (isExecutableFile(full, platform)) return full;
			}
		}
		return undefined;
	} catch {
		return undefined;
	}
}

/** True when an `orca` executable is found via `XIEGENT_ORCA_BIN` or `PATH`. */
export function isOrcaInstalled(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
	return findOrcaBin(env, platform) !== undefined;
}

/** True when at least one Orca session environment variable is non-blank. */
export function isOrcaSessionActive(env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		if (!env || typeof env !== "object") return false;
		for (const key of ORCA_SESSION_ENV_VARS) {
			const value = env[key];
			if (typeof value === "string" && value.trim() !== "") return true;
		}
		return false;
	} catch {
		return false;
	}
}

/** True only when this process is inside an Orca session AND `orca` is installed. */
export function isOrcaAvailable(env: NodeJS.ProcessEnv = process.env, opts?: OrcaAvailableOptions | string): boolean {
	try {
		if (!isOrcaSessionActive(env)) return false;
		if (typeof opts === "string") return isOrcaInstalled(env, opts);
		if (typeof opts?.orcaInstalled === "function") return Boolean(opts.orcaInstalled());
		return isOrcaInstalled(env, opts?.platform ?? process.platform);
	} catch {
		return false;
	}
}

/** First line of every pi extension Orca writes; the package's own copies start with it too. */
const ORCA_MANAGED_MARK = "@orca-managed-pi-extension";

/** The agent dir's settings.json switches `<agentDir>/extensions/<name>` off (`pi config` writes `-extensions/<name>`). */
function isDisabledInSettings(agentDir: string, name: string): boolean {
	try {
		const settings: unknown = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		const entries = (settings as { extensions?: unknown } | null)?.extensions;
		return Array.isArray(entries) && entries.some((e) => typeof e === "string" && /^[-!]/.test(e) && e.replaceAll("\\", "/").endsWith(`/${name}`));
	} catch {
		return false;
	}
}

/**
 * True when Orca's own copy of `name` sits in `<agentDir>/extensions/` and settings.json does not switch it off, so pi loads it
 * next to this package. Orca keeps that copy up to date, so the package's copy registers nothing: Orca's ownership check compares
 * process ids only, and two copies in one process each reported every status event.
 */
export function hasOrcaManagedCopy(name: string, env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		// pi expands a leading `~` in this variable too.
		const agentDir = env.PI_CODING_AGENT_DIR?.trim().replace(/^~(?=$|[\\/])/, os.homedir()) || path.join(os.homedir(), ".pi", "agent");
		const text = fs.readFileSync(path.join(agentDir, "extensions", name), "utf8");
		return text.slice(0, 200).includes(ORCA_MANAGED_MARK) && !isDisabledInSettings(agentDir, name);
	} catch {
		return false;
	}
}
