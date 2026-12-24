/**
 * Which extensions a child `pi` process loads.
 *
 * A child used to load every extension of the user's settings, so each task waited for the whole set
 * before its first prompt: measured with PI_TIMING=1 on Pi-Bolt (JIT off, extensions run in the
 * interpreter), 57-81 s with every extension against 1.4 s with none and 9.6 s with xiegent alone.
 * Most of that time went to extensions no child uses (telegram bridge, webfetch, LSP/IDE tools,
 * ask_user, opensec Agent/todo/fff, Orca terminal UI) or to model providers the child's model does
 * not need (one provider package alone took 28-36 s).
 *
 * childExtensionArgs rebuilds the user's extension list from settings.json, drops those two kinds,
 * and returns `--no-extensions` plus one `-e` per extension that stays. It returns [] (the child loads
 * everything, as before) whenever it cannot reproduce the list exactly: an unreadable settings file,
 * a package filter, an unknown source form, a package that is not installed where pi installs it,
 * project-local extensions (`.pi/settings.json`, `.pi/extensions`), built-in extension names of the
 * running pi that cannot be read, or XIEGENT_CHILD_EXTENSIONS=off.
 * Built-ins pass back every name the running pi has: pi 1.4.0 has no `usage`, and a child given
 * `-e builtin:usage` stops at start with "Unknown built-in extension". A compiled Pi-Bolt binary lists
 * what this file's BUILTINS knew, so a newer binary that renamed or dropped one still fails that way:
 * child-run.ts then sets the process-global `fullLoad` flag and spawns the task once more without
 * `--no-extensions`, as before this filter.
 * xiegent itself always stays: the copy settings.json names, or the package that runs this code when
 * settings names none, so the child guards load in every child that gets the reduced list.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isOff } from "../shared/flags.ts";
import { FOLLOW_SUBS_ENV, readAccounts } from "./account-hooks.ts";

/** Extensions only the lead uses: no child role has their tools, and the telegram bridge must not poll from a child. */
const LEAD_ONLY = new Set([
	"pi-telegram",
	"telegram-skill-menu",
	"pi-webfetch",
	"pi-web-access",
	"pi-lsp",
	"pi-ide",
	"pi-ask-user",
	"opensec-pi-subagents",
	"opensec-pi-todo",
	"rpiv-todo",
	"opensec-pi-fff",
]);
const LEAD_ONLY_PREFIXES = ["orca-"];

/**
 * Packages that only register a model provider (or patch its requests), loaded only when the child's model uses that
 * provider: `providerPackages` in ~/.pi/agent/xiegent-task.json (`{ "<package name>": ["<provider>", ...] }`).
 * Missing or not that shape: {} (every provider package loads).
 */
function readProviderPackages(agentDir: string): Record<string, string[]> {
	let raw: unknown;
	try {
		raw = (JSON.parse(fs.readFileSync(path.join(agentDir, "xiegent-task.json"), "utf8")) as { providerPackages?: unknown } | null)?.providerPackages;
	} catch {
		return {};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string[]> = {};
	for (const [name, providers] of Object.entries(raw)) {
		if (Array.isArray(providers) && providers.every((p) => typeof p === "string")) out[name] = providers;
	}
	return out;
}

/**
 * Pi's built-in extensions (Pi-Bolt's PI_TIMING lists them as builtin:<name>); `--no-extensions` turns them off,
 * so each one the running pi has is passed back.
 */
export const BUILTINS = ["mcp", "codemode", "tool-search", "usage", "llama.cpp"];

const PI_PACKAGE = "@earendil-works/pi-coding-agent";

export const CHILD_EXTENSIONS_ENV = "XIEGENT_CHILD_EXTENSIONS";

/** Startup error of a pi given a built-in name it does not have. */
export const UNKNOWN_BUILTIN_STDERR = "Unknown built-in extension";

/**
 * Process-global switch (shared state must live here, not in a module variable: the SDK loads every
 * extension through its own jiti loader, and /reload makes another copy).
 */
export interface ChildExtensionsFlag {
	/** A child died at startup on an unknown built-in name: every child loads every extension from now on. */
	fullLoad: boolean;
}

const CHILD_EXTENSIONS_KEY = Symbol.for("xiegent.childExtensions.v1");

function childExtensionsFlag(): ChildExtensionsFlag {
	const globals = globalThis as unknown as Record<symbol, ChildExtensionsFlag | undefined>;
	return (globals[CHILD_EXTENSIONS_KEY] ??= { fullLoad: false });
}

/** True once a child died on UNKNOWN_BUILTIN_STDERR: childExtensionArgs then always returns []. */
export function childFullLoad(): boolean {
	return childExtensionsFlag().fullLoad;
}

/** Load every extension in every child of this process (see child-run.ts, one restart per task). */
export function armChildFullLoad(): void {
	childExtensionsFlag().fullLoad = true;
}

export interface ChildExtensionOpts {
	/** The model this spawn runs (`provider/id`); undefined loads every provider package. */
	model?: string;
	/** The child's working directory (project-local extensions make the list unreproducible). */
	cwd: string;
	agentDir?: string;
	env?: NodeJS.ProcessEnv;
	/** Root of the xiegent package, passed with `-e` when settings.json names no xiegent package (default: the package this file belongs to). */
	selfRoot?: string;
	/** Built-in extension names the child's pi has (default: runningPiBuiltins()); null when unknown, which loads everything. */
	builtins?: ReadonlySet<string> | null;
}

const SELF_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

/** Built-in names in `dist/extensions/index.js` of the pi package that holds `file`; undefined when `file` is not inside one. */
function builtinsOfPiPackageAt(file: string): Set<string> | undefined {
	let dir = path.dirname(fs.realpathSync(file));
	for (;;) {
		if (packageJsonName(dir) === PI_PACKAGE) {
			const source = fs.readFileSync(path.join(dir, "dist", "extensions", "index.js"), "utf8");
			const names = new Set([...source.matchAll(/\bname:\s*"([^"]+)"/g)].map((m) => m[1]));
			return names.size > 0 ? names : undefined;
		}
		const up = path.dirname(dir);
		if (up === dir) return undefined;
		dir = up;
	}
}

/** `node_modules/@earendil-works/pi-coding-agent/package.json` in `root` or an ancestor (pi's exports have no `require` condition). */
function piPackageJsonFrom(root: string): string | undefined {
	let dir = path.resolve(root);
	for (;;) {
		const candidate = path.join(dir, "node_modules", ...PI_PACKAGE.split("/"), "package.json");
		if (isFile(candidate)) return candidate;
		const up = path.dirname(dir);
		if (up === dir) return undefined;
		dir = up;
	}
}

/**
 * Built-in extension names of the pi that runs this process. A child runs the same pi (child-run.ts piInvocation).
 * Read from the pi package that holds the running script, else from the pi package installed for this package; a
 * compiled Pi-Bolt binary (`/$bunfs/`) keeps BUILTINS, which were read from its PI_TIMING. Undefined when no
 * list can be read.
 */
export function runningPiBuiltins(script: string | undefined = process.argv[1], fallbackRoot: string = SELF_ROOT): ReadonlySet<string> | undefined {
	if (script?.startsWith("/$bunfs/")) return new Set(BUILTINS);
	try {
		const fromScript = script ? builtinsOfPiPackageAt(script) : undefined;
		if (fromScript) return fromScript;
		const installed = piPackageJsonFrom(fallbackRoot);
		return installed ? builtinsOfPiPackageAt(installed) : undefined;
	} catch {
		return undefined;
	}
}

class Unreproducible extends Error {}

function samePath(a: string, b: string): boolean {
	const norm = (p: string) => {
		let r = path.resolve(p);
		try {
			r = fs.realpathSync(r);
		} catch {
			/* keep the resolved path */
		}
		return process.platform === "win32" || process.platform === "darwin" ? r.toLowerCase() : r;
	};
	return norm(a) === norm(b);
}

/** `npm:@scope/name@1.2.3` -> `@scope/name`; `git:github.com/o/r@v1` -> `github.com/o/r`. */
function stripVersion(spec: string): string {
	const at = spec.lastIndexOf("@");
	return at > 0 ? spec.slice(0, at) : spec;
}

/** Name used for the lead-only and provider tables: the package name without scope, or the file name without extension. */
function shortName(nameOrPath: string): string {
	const base = path.basename(nameOrPath.replace(/[\\/]+$/, ""));
	return base.replace(/\.(ts|js|mjs|cjs)$/i, "");
}

function packageJsonName(dir: string): string | undefined {
	try {
		const name = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"))?.name;
		return typeof name === "string" ? name : undefined;
	} catch {
		return undefined;
	}
}

function isFile(p: string): boolean {
	try {
		return fs.statSync(p).isFile();
	} catch {
		return false;
	}
}

/** Use `extensions/child-entry.ts` when present as a file so children skip lead-only modules; otherwise fall back to the package root. */
function xiegentEntry(dir: string): string {
	const childEntry = path.join(dir, "extensions", "child-entry.ts");
	return isFile(childEntry) ? childEntry : dir;
}

function isXiegentChildEntry(filePath: string, selfName: string): boolean {
	const fold = (s: string) => (process.platform === "win32" || process.platform === "darwin" ? s.toLowerCase() : s);
	return (
		fold(path.basename(filePath)) === "child-entry.ts" &&
		fold(path.basename(path.dirname(filePath))) === "extensions" &&
		isFile(filePath) &&
		packageJsonName(path.resolve(filePath, "..", "..")) === selfName
	);
}

function isLeadOnly(name: string): boolean {
	return LEAD_ONLY.has(name) || LEAD_ONLY_PREFIXES.some((p) => name.startsWith(p));
}

function providerOf(model: string | undefined): string | undefined {
	if (!model) return undefined;
	const slash = model.indexOf("/");
	return slash > 0 ? model.slice(0, slash) : undefined;
}

/** Installed directory of one `packages` source, as pi installs it under the agent directory. */
function packageDir(source: string, agentDir: string): { dir: string; name: string } {
	if (source.startsWith("npm:")) {
		const name = stripVersion(source.slice(4));
		if (!name) throw new Unreproducible(source);
		return { dir: path.join(agentDir, "npm", "node_modules", ...name.split("/")), name: shortName(name) };
	}
	if (source.startsWith("git:")) {
		const repo = stripVersion(source.slice(4)).replace(/\.git$/, "");
		if (!/^[\w.-]+\/[\w.-]+\/[\w.-]+$/.test(repo)) throw new Unreproducible(source);
		return { dir: path.join(agentDir, "git", ...repo.split("/")), name: shortName(repo) };
	}
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source) || /^[+!-]/.test(source)) throw new Unreproducible(source);
	const dir = path.resolve(agentDir, source);
	return { dir, name: shortName(dir) };
}

/** `packages` with Pi-Bolt's `piBolt.packages` overlay applied (`-<source>` removes, anything else adds). */
function packageSources(settings: any): unknown[] {
	const base: unknown[] = settings.packages === undefined ? [] : settings.packages;
	if (!Array.isArray(base)) throw new Unreproducible("packages");
	const overlay = settings.piBolt?.packages;
	if (overlay === undefined) return [...base];
	if (!Array.isArray(overlay) || settings.piBolt?.packagesOverlay !== true) throw new Unreproducible("piBolt.packages");
	let out = [...base];
	for (const entry of overlay) {
		if (typeof entry === "string" && entry.startsWith("-")) {
			const drop = stripVersion(entry.slice(1));
			out = out.filter((e) => !(typeof e === "string" && stripVersion(e) === drop));
		} else out.push(entry);
	}
	return out;
}

/** `~/.pi/agent/extensions` entries pi discovers: `*.ts`/`*.js` files and directories with index.ts/js or package.json. */
function discoveredExtensions(agentDir: string): string[] {
	const dir = path.join(agentDir, "extensions");
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch {
		return [];
	}
	const out: string[] = [];
	for (const name of names.sort()) {
		const p = path.join(dir, name);
		let st: fs.Stats;
		try {
			st = fs.statSync(p);
		} catch {
			continue;
		}
		if (st.isFile() && /\.(ts|js)$/i.test(name)) out.push(p);
		else if (st.isDirectory() && ["index.ts", "index.js", "package.json"].some((f) => fs.existsSync(path.join(p, f)))) out.push(p);
	}
	return out;
}

function hasProjectExtensions(cwd: string, agentDir: string): boolean {
	const projectPi = path.join(cwd, ".pi");
	if (samePath(projectPi, path.dirname(agentDir))) return false; // cwd is the home folder: its .pi is the user config
	return fs.existsSync(path.join(projectPi, "settings.json")) || fs.existsSync(path.join(projectPi, "extensions"));
}

/**
 * Extension arguments for one child spawn: `--no-extensions` and the `-e` list, or [] to load every
 * extension (the behavior before this filter) when the list cannot be reproduced.
 */
export function childExtensionArgs(opts: ChildExtensionOpts): string[] {
	const env = opts.env ?? process.env;
	if (isOff(CHILD_EXTENSIONS_ENV, env)) return [];
	if (childFullLoad()) return []; // a child already stopped on a built-in name this pi lacks
	const agentDir = opts.agentDir ?? (env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), ".pi", "agent"));
	const selfRoot = opts.selfRoot ?? SELF_ROOT;
	try {
		if (hasProjectExtensions(opts.cwd, agentDir)) return [];
		const known = opts.builtins === undefined ? runningPiBuiltins() : opts.builtins;
		if (!known) return []; // a built-in name the running pi lacks would stop the child, so load everything
		const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
		if (!settings || typeof settings !== "object" || Array.isArray(settings)) return [];
		const provider = providerOf(opts.model);
		const providerPackages = readProviderPackages(agentDir);
		// An account provider (account hooks, #100) needs its company's package too. Skip the hooks when following
		// accounts is off or the provider is already a base provider in providerPackages.
		const accountOf =
			provider === undefined || isOff(FOLLOW_SUBS_ENV, env) || Object.values(providerPackages).some((p) => p.includes(provider))
				? undefined
				: readAccounts()?.get(provider);
		const keepProvider = (name: string) => {
			const providers = providerPackages[name];
			return !providers || provider === undefined || providers.includes(provider) || (accountOf !== undefined && providers.includes(accountOf));
		};
		const selfName = packageJsonName(selfRoot);
		if (!selfName) return [];
		let hasXiegent = false;

		const paths: string[] = [];
		const add = (p: string) => {
			if (!paths.some((q) => samePath(q, p))) paths.push(p);
		};
		for (const p of discoveredExtensions(agentDir)) {
			if (isLeadOnly(shortName(p)) || !keepProvider(shortName(p))) continue;
			if (packageJsonName(p) === selfName) {
				hasXiegent = true;
				add(xiegentEntry(p));
			} else {
				add(p);
			}
		}
		const disabledBuiltins = new Set<string>();
		const extraBuiltins: string[] = [];

		for (const entry of packageSources(settings)) {
			let source: string;
			if (typeof entry === "string") source = entry;
			else if (entry && typeof entry === "object" && typeof (entry as any).source === "string") {
				const filter = (entry as any).extensions;
				if (Array.isArray(filter) && filter.length === 0) continue; // the package loads no extension
				if (filter !== undefined) return []; // a filter pi applies inside the package: not reproducible with -e
				source = (entry as any).source;
			} else return [];
			const { dir, name } = packageDir(source, agentDir);
			if (isLeadOnly(name) || !keepProvider(name)) continue;
			if (!fs.existsSync(dir)) return []; // not installed where pi installs it: let pi resolve it
			if (packageJsonName(dir) === selfName) {
				hasXiegent = true;
				add(xiegentEntry(dir));
			} else {
				add(dir);
			}
		}

		const configured = settings.extensions === undefined ? [] : settings.extensions;
		if (!Array.isArray(configured)) return [];
		for (const entry of configured) {
			if (typeof entry !== "string") return [];
			const builtin = /^(-?)builtin:(.+)$/.exec(entry);
			if (builtin) {
				if (builtin[1]) disabledBuiltins.add(builtin[2]);
				else extraBuiltins.push(builtin[2]);
				continue;
			}
			if (/^[+!-]/.test(entry)) return [];
			const p = path.resolve(agentDir, entry.replace(/^~(?=$|[\\/])/, os.homedir()));
			if (isLeadOnly(shortName(p)) || !keepProvider(shortName(p))) continue;
			if (!fs.existsSync(p)) return [];
			if (packageJsonName(p) === selfName) {
				hasXiegent = true;
				add(xiegentEntry(p));
			} else if (isXiegentChildEntry(p, selfName)) {
				hasXiegent = true;
				add(p);
			} else {
				add(p);
			}
		}

		// The guards must load: keep the xiegent copy settings names, or pass the running one when it names none.
		if (!hasXiegent) add(xiegentEntry(selfRoot));

		const args = ["--no-extensions"];
		for (const p of paths) args.push("-e", p);
		// Every name the running pi has (a built-in added after BUILTINS would otherwise be silently lost for
		// children): BUILTINS order first, then the rest in alphabetical order, then settings' extra names.
		const ordered = [
			...BUILTINS.filter((name) => known.has(name)),
			...[...known].filter((name) => !BUILTINS.includes(name)).sort(),
			...extraBuiltins,
		];
		const builtins: string[] = [];
		for (const b of ordered) {
			if (!disabledBuiltins.has(b) && !builtins.includes(b)) builtins.push(b);
		}
		for (const b of builtins) args.push("-e", `builtin:${b}`);
		return args;
	} catch {
		return [];
	}
}
