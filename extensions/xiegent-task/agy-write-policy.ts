import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { agyWriteArgs, type AgyInvocation } from "./agy-child.ts";

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");
// Canonical JSON: object keys in lexical order, array order significant. The settings value is stored separately from argv.
export function agyWriteCombo(args: readonly string[]): string {
	const argv: string[] = [];
	let settings: unknown;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		if (flag === "--model" || flag === "--print-timeout") { i++; continue; }
		argv.push(flag);
		if (flag === "--settings") settings = JSON.parse(args[++i]);
	}
	return sha256(JSON.stringify({ argv, clone: "independent", settings }, (_, v) => v && typeof v === "object" && !Array.isArray(v)
		? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v));
}
const combo = agyWriteCombo(agyWriteArgs("neon", 1000));
const ENV_ALLOW_VERSION = 1;

type Platform = { os: string; arch: string; build: string };
type WriteKey = { platform: Platform; agyVersion: string; combo: string; envPolicy: { envAllowVersion: number; hooks: string } };
export interface AgyWriteDeps {
	resolveBin: () => AgyInvocation | undefined;
	platform?: () => Platform;
	runVersion?: (command: string, args: string[], options: ExecFileSyncOptionsWithStringEncoding) => string;
	pluginDir?: string;
	readFile?: (file: string) => Buffer;
}

const STATE = Symbol.for("xiegent.agyWritePolicy.v1");
type PolicyState = { versions: Map<string, string | undefined>; logged: boolean; reasons?: Set<string> };
const host = globalThis as typeof globalThis & { [STATE]?: PolicyState };
const state: PolicyState = host[STATE] ??= { versions: new Map(), logged: false };
// A state left by an earlier module copy (before /reload) has no reasons set: add it in place, never replace the state.
state.reasons ??= new Set();

function hostPlatform(): Platform {
	let build = os.release();
	if (process.platform === "win32") {
		// os.release() omits the update build revision (e.g. .9974), so it alone cannot identify the measured Windows build.
		const reg = path.join(process.env.SystemRoot!, "System32", "reg.exe");
		const values = execFileSync(reg, ["query", "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", "/v", "UBR"], { encoding: "utf8", timeout: 10_000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
		const revision = /^\s*UBR\s+REG_DWORD\s+(0x[\da-f]+)\s*$/im.exec(values);
		const number = /^\d+\.\d+\.(\d+)$/.exec(build);
		if (!number || !revision) throw new Error("unknown Windows build");
		build = `${number[1]}.${Number(revision[1])}`;
	}
	return { os: process.platform, arch: process.arch, build };
}

const semver = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
function versionOf(inv: AgyInvocation, run: NonNullable<AgyWriteDeps["runVersion"]>): string | undefined {
	if (!path.isAbsolute(inv.bin)) return undefined;
	if (!state.versions.has(inv.bin)) {
		state.versions.set(inv.bin, undefined); // a failed probe isn't retried either
		const output = run(inv.command, [...inv.prefix, "--version"], {
			encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", shell: false, windowsHide: true,
			cwd: os.homedir(), stdio: ["ignore", "pipe", "pipe"], env: { SystemRoot: process.env.SystemRoot, AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
		});
		const version = output.replace(/\r?\n$/, "").replace(/^agy (?:version )?/, "");
		if (semver.test(version)) state.versions.set(inv.bin, version);
	}
	return state.versions.get(inv.bin);
}

function hooksHash(root: string, read: (file: string) => Buffer): string {
	const files: string[] = ["hooks.json"];
	function walk(dir: string): void {
		if (!fs.lstatSync(path.join(root, dir)).isDirectory()) throw new Error("invalid hooks directory");
		for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true })) {
			const rel = `${dir}/${entry.name}`;
			if (entry.isDirectory()) walk(rel);
			else files.push(rel);
		}
	}
	walk("hooks");
	return sha256(JSON.stringify(files.sort().map(rel => {
		const file = path.join(root, rel);
		if (!fs.lstatSync(file).isFile()) throw new Error("invalid hook file");
		return [rel, sha256(read(file))];
	})));
}

export function computeAgyWriteKey(deps: AgyWriteDeps): WriteKey | undefined {
	try {
		const inv = deps.resolveBin();
		const agyVersion = inv && versionOf(inv, deps.runVersion ?? execFileSync);
		if (!agyVersion) return undefined;
		const platform = (deps.platform ?? hostPlatform)();
		const hooks = hooksHash(deps.pluginDir ?? path.join(os.homedir(), ".gemini", "config", "plugins", "xiegent"), deps.readFile ?? fs.readFileSync);
		const key = { platform, agyVersion, combo, envPolicy: { envAllowVersion: ENV_ALLOW_VERSION, hooks } };
		return validKey(key) ? key : undefined;
	} catch { return undefined; }
}

const fields = (value: unknown, names: string[]): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === names.length && names.every(n => Object.hasOwn(value, n));
const token = (v: unknown, re: RegExp): boolean => typeof v === "string" && re.test(v);
const digest = /^[a-f0-9]{64}$/;
function validKey(k: unknown): k is WriteKey {
	if (!fields(k, ["platform", "agyVersion", "combo", "envPolicy"]) || !fields(k.platform, ["os", "arch", "build"]) || !fields(k.envPolicy, ["envAllowVersion", "hooks"])) return false;
	return token(k.platform.os, /^[a-z][a-z0-9]*$/) && token(k.platform.arch, /^[a-z][a-z0-9_]*$/) && token(k.platform.build, /^[0-9][a-zA-Z0-9.+_-]*$/) &&
		token(k.agyVersion, semver) && token(k.combo, digest) && Number.isSafeInteger(k.envPolicy.envAllowVersion) && token(k.envPolicy.hooks, digest);
}
function validList(list: unknown): list is { version: 1; entries: WriteKey[] } {
	return fields(list, ["version", "entries"]) && list.version === 1 && Array.isArray(list.entries) && list.entries.every(validKey);
}
export function matchPassList(key: unknown, list: unknown): boolean {
	return validKey(key) && validList(list) && list.entries.some(entry => isDeepStrictEqual(entry, key));
}

export function agyWriteDecision(models: unknown, deps: AgyWriteDeps, list?: unknown): { allow: string[]; reason?: string } {
	if (list === undefined) {
		try {
			const file = fileURLToPath(new URL("../../config/agy-write-pass-list.json", import.meta.url));
			list = JSON.parse((deps.readFile ?? fs.readFileSync)(file).toString("utf8"));
		} catch { return { allow: [], reason: "unreadable pass list" }; }
	}
	if (!validList(list)) return { allow: [], reason: "invalid pass list" };
	if (!list.entries.length) return { allow: [], reason: "empty pass list" };
	const key = computeAgyWriteKey(deps);
	if (!key || !matchPassList(key, list)) return { allow: [], reason: key ? "tuple mismatch" : "unreadable tuple" };
	const allow = Object.entries(models ?? {}).filter(([, m]) => m?.cli === "agy" && m.pi?.canEdit === true && typeof m.pi.ref === "string" && m.pi.ref.startsWith("agy/"));
	return { allow: allow.map(([id]) => id) };
}

export function logAgyWriteDisabled(reason: string, log: (line: string) => void): void {
	// Once per distinct reason: a later different reason (no write scope, tuple mismatch) is still explained.
	const reasons = (state.reasons ??= new Set());
	if (!reasons.has(reason)) {
		reasons.add(reason);
		state.logged = true;
		log(`agy-write: disabled (${reason})`);
	}
}
